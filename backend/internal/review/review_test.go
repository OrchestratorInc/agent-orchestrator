package review

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/cdc"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
)

// --- fakes ---

type fakeStore struct {
	review                *domain.Review
	reviews               map[domain.ReviewerHarness]domain.Review
	runs                  []domain.ReviewRun
	listAllReviewRunHits  int
	agentSessionUpdates   []struct{ id, agentSessionID string }
	reviewerConfigUpdates []struct {
		sessionID domain.SessionID
		harness   domain.ReviewerHarness
		config    domain.AgentConfig
	}
	upsertErr     error
	upsertErrCall int
	upsertCalls   int
	// insertErr, when set, makes the next InsertReviewRun model a concurrent
	// writer that already recorded a run for this commit: it records that
	// winner (so a follow-up GetReviewRunBySessionAndSHA finds it) and returns
	// insertErr instead of recording the caller's run.
	insertErr              error
	insertErrWinnerAtFront bool
	recoverableReviews     []domain.Review
	recoverableReviewsErr  error
	recoveryErrors         map[string]string
	settledReviewIDs       []string
}

func (f *fakeStore) UpsertReview(_ context.Context, r domain.Review) error {
	f.upsertCalls++
	if f.upsertErr != nil && f.upsertCalls == f.upsertErrCall {
		return f.upsertErr
	}
	cp := r
	f.review = &cp
	if f.reviews == nil {
		f.reviews = make(map[domain.ReviewerHarness]domain.Review)
	}
	if existing, ok := f.reviews[r.Harness]; ok {
		cp.ID = existing.ID
		cp.CreatedAt = existing.CreatedAt
		if cp.AgentSessionID == "" {
			cp.AgentSessionID = existing.AgentSessionID
		}
		if cp.ReviewerLaunchID == "" {
			cp.ReviewerLaunchID = existing.ReviewerLaunchID
		}
		if cp.ReviewerActivityState == "" {
			cp.ReviewerActivityState = existing.ReviewerActivityState
		}
		f.review = &cp
	}
	f.reviews[r.Harness] = cp
	return nil
}
func (f *fakeStore) SetReviewInterfaceMode(_ context.Context, id string, mode domain.ReviewerInterfaceMode, _ time.Time) (bool, error) {
	updated := false
	for harness, review := range f.reviews {
		if review.ID != id {
			continue
		}
		review.InterfaceMode = mode
		if mode == domain.ReviewerInterfaceChat {
			review.ReviewerHandleID = ""
			review.ControllerGeneration = ""
		} else {
			review.ProviderConversationID = ""
		}
		f.reviews[harness] = review
		f.review = &review
		updated = true
	}
	if !updated && f.review != nil && f.review.ID == id {
		f.review.InterfaceMode = mode
		if mode == domain.ReviewerInterfaceChat {
			f.review.ReviewerHandleID = ""
			f.review.ControllerGeneration = ""
		} else {
			f.review.ProviderConversationID = ""
		}
		updated = true
	}
	return updated, nil
}
func (f *fakeStore) SettleReviewChatWork(_ context.Context, reviewID string, _ time.Time) error {
	f.settledReviewIDs = append(f.settledReviewIDs, reviewID)
	for harness, review := range f.reviews {
		if review.ID == reviewID {
			review.ControllerGeneration = ""
			f.reviews[harness] = review
			f.review = &review
		}
	}
	return nil
}
func (f *fakeStore) RestoreReviewLaunchState(_ context.Context, review domain.Review, _ time.Time) (bool, error) {
	if f.reviews == nil && (f.review == nil || f.review.ID != review.ID) {
		return false, nil
	}
	cp := review
	if f.review != nil && f.review.ID == review.ID {
		f.review = &cp
	}
	if f.reviews != nil {
		f.reviews[review.Harness] = cp
	}
	return true, nil
}
func (f *fakeStore) mutateReview(harness domain.ReviewerHarness, fn func(*domain.Review)) {
	if review, ok := f.reviews[harness]; ok {
		fn(&review)
		f.reviews[harness] = review
		f.review = &review
		return
	}
	if f.review != nil && f.review.Harness == harness {
		fn(f.review)
	}
}
func (f *fakeStore) SetSessionReviewerConfig(_ context.Context, id domain.SessionID, harness domain.ReviewerHarness, config domain.AgentConfig, _ time.Time) (bool, error) {
	f.reviewerConfigUpdates = append(f.reviewerConfigUpdates, struct {
		sessionID domain.SessionID
		harness   domain.ReviewerHarness
		config    domain.AgentConfig
	}{sessionID: id, harness: harness, config: config})
	return true, nil
}
func (f *fakeStore) GetReviewBySession(_ context.Context, _ domain.SessionID) (domain.Review, bool, error) {
	if f.review == nil {
		return domain.Review{}, false, nil
	}
	return *f.review, true, nil
}
func (f *fakeStore) GetReviewBySessionAndHarness(_ context.Context, _ domain.SessionID, harness domain.ReviewerHarness) (domain.Review, bool, error) {
	if f.reviews != nil {
		review, ok := f.reviews[harness]
		return review, ok, nil
	}
	if f.review != nil && f.review.Harness == harness {
		return *f.review, true, nil
	}
	return domain.Review{}, false, nil
}
func (f *fakeStore) ListReviewsBySession(_ context.Context, _ domain.SessionID) ([]domain.Review, error) {
	if f.reviews != nil {
		out := make([]domain.Review, 0, len(f.reviews))
		for _, review := range f.reviews {
			out = append(out, review)
		}
		return out, nil
	}
	if f.review == nil {
		return nil, nil
	}
	return []domain.Review{*f.review}, nil
}
func (f *fakeStore) ClearReviewerHandle(_ context.Context, id domain.SessionID) error {
	if f.review != nil && f.review.SessionID == id {
		f.review.ReviewerHandleID = ""
	}
	for harness, review := range f.reviews {
		if review.SessionID == id {
			review.ReviewerHandleID = ""
			f.reviews[harness] = review
		}
	}
	return nil
}
func (f *fakeStore) ClearReviewerHandleByHarness(_ context.Context, _ domain.SessionID, harness domain.ReviewerHarness) error {
	if f.review != nil && f.review.Harness == harness {
		f.review.ReviewerHandleID = ""
	}
	if f.reviews != nil {
		review, ok := f.reviews[harness]
		if !ok {
			return nil
		}
		review.ReviewerHandleID = ""
		f.reviews[harness] = review
	}
	return nil
}
func (f *fakeStore) InsertReviewRun(_ context.Context, r domain.ReviewRun) error {
	if f.insertErr != nil {
		winner := r
		winner.ID = "winner-" + r.ID
		if f.insertErrWinnerAtFront {
			f.runs = append([]domain.ReviewRun{winner}, f.runs...)
		} else {
			f.runs = append(f.runs, winner)
		}
		return f.insertErr
	}
	// Mirrors idx_review_run_session_pr_sha_harness. Harness is part of the key so
	// a second reviewer on the same commit is a distinct pass, not a duplicate.
	for _, existing := range f.runs {
		if existing.SessionID == r.SessionID &&
			existing.PRURL == r.PRURL &&
			existing.TargetSHA == r.TargetSHA &&
			existing.Harness == r.Harness &&
			existing.TargetSHA != "" &&
			existing.Status.IsActive() {
			return domain.ErrDuplicateReviewRun
		}
	}
	f.runs = append(f.runs, r)
	return nil
}
func (f *fakeStore) UpdateReviewAgentSessionID(_ context.Context, id, agentSessionID string) (bool, error) {
	f.agentSessionUpdates = append(f.agentSessionUpdates, struct{ id, agentSessionID string }{id: id, agentSessionID: agentSessionID})
	if f.review != nil && f.review.ID == id {
		f.review.AgentSessionID = agentSessionID
	}
	for harness, review := range f.reviews {
		if review.ID == id {
			review.AgentSessionID = agentSessionID
			f.reviews[harness] = review
		}
	}
	return true, nil
}

// applyReviewRunPatch mirrors the store's guarded transition for the fakes.
func applyReviewRunPatch(run *domain.ReviewRun, to domain.ReviewRunStatus, patch domain.ReviewRunPatch) {
	run.Status = to
	if patch.Verdict != "" {
		run.Verdict = patch.Verdict
	}
	if patch.Body != nil {
		run.Body = *patch.Body
	}
	if patch.GithubReviewID != nil {
		run.GithubReviewID = *patch.GithubReviewID
	}
	if patch.AutoInjectReview != nil {
		run.AutoInjectReview = *patch.AutoInjectReview
	}
	if patch.ReviewerModel != nil {
		run.ReviewerModel = *patch.ReviewerModel
	}
	if patch.FailureReason != "" {
		run.FailureReason = patch.FailureReason
	}
	if patch.CancelledBy != "" {
		run.CancelledBy = patch.CancelledBy
	}
	if patch.LaunchID != "" {
		run.LaunchID = patch.LaunchID
	}
	if patch.LaunchingAt != nil {
		run.LaunchingAt = patch.LaunchingAt
	}
	if patch.StartedAt != nil {
		run.StartedAt = patch.StartedAt
	}
	if patch.ClearFirstActivity {
		run.FirstActivityAt = nil
	} else if patch.FirstActivityAt != nil {
		run.FirstActivityAt = patch.FirstActivityAt
	}
	if patch.CancelRequestedAt != nil {
		run.CancelRequestedAt = patch.CancelRequestedAt
	}
	if patch.EndedAt != nil {
		run.EndedAt = patch.EndedAt
	}
}

func reviewRunStatusIn(status domain.ReviewRunStatus, from []domain.ReviewRunStatus) bool {
	for _, s := range from {
		if s == status {
			return true
		}
	}
	return false
}

func (f *fakeStore) TransitionReviewRun(_ context.Context, id string, from []domain.ReviewRunStatus, to domain.ReviewRunStatus, patch domain.ReviewRunPatch) (bool, error) {
	for i := range f.runs {
		if f.runs[i].ID == id {
			if !reviewRunStatusIn(f.runs[i].Status, from) {
				return false, nil
			}
			applyReviewRunPatch(&f.runs[i], to, patch)
			return true, nil
		}
	}
	return false, nil
}
func (f *fakeStore) TransitionReviewRunsBySession(_ context.Context, sessionID domain.SessionID, harness *domain.ReviewerHarness, from []domain.ReviewRunStatus, to domain.ReviewRunStatus, patch domain.ReviewRunPatch) ([]string, error) {
	var ids []string
	for i := range f.runs {
		if f.runs[i].SessionID != sessionID || !reviewRunStatusIn(f.runs[i].Status, from) {
			continue
		}
		if harness != nil && f.runs[i].Harness != *harness {
			continue
		}
		applyReviewRunPatch(&f.runs[i], to, patch)
		ids = append(ids, f.runs[i].ID)
	}
	return ids, nil
}
func (f *fakeStore) TransitionReviewRunsForOlderSHA(_ context.Context, sessionID domain.SessionID, prURL, targetSHA string, from []domain.ReviewRunStatus, to domain.ReviewRunStatus, patch domain.ReviewRunPatch) ([]string, error) {
	var ids []string
	for i := range f.runs {
		if f.runs[i].SessionID == sessionID && f.runs[i].PRURL == prURL && f.runs[i].TargetSHA != targetSHA && reviewRunStatusIn(f.runs[i].Status, from) {
			applyReviewRunPatch(&f.runs[i], to, patch)
			ids = append(ids, f.runs[i].ID)
		}
	}
	return ids, nil
}
func (f *fakeStore) MarkReviewRunsFirstActivity(_ context.Context, reviewID, launchID string, at time.Time) (int64, error) {
	var n int64
	for i := range f.runs {
		run := &f.runs[i]
		if run.ReviewID == reviewID && run.LaunchID == launchID && launchID != "" && (run.Status == domain.ReviewRunLaunching || run.Status == domain.ReviewRunRunning) && run.FirstActivityAt == nil {
			t := at
			run.FirstActivityAt = &t
			n++
		}
	}
	return n, nil
}
func (f *fakeStore) GetReviewRun(_ context.Context, id string) (domain.ReviewRun, bool, error) {
	for _, r := range f.runs {
		if r.ID == id {
			return r, true, nil
		}
	}
	return domain.ReviewRun{}, false, nil
}
func (f *fakeStore) GetReviewRunBySessionPRAndSHA(_ context.Context, sessionID domain.SessionID, prURL, sha string) (domain.ReviewRun, bool, error) {
	for i := len(f.runs) - 1; i >= 0; i-- {
		if f.runs[i].SessionID == sessionID && f.runs[i].PRURL == prURL && f.runs[i].TargetSHA == sha {
			return f.runs[i], true, nil
		}
	}
	return domain.ReviewRun{}, false, nil
}
func (f *fakeStore) GetReviewRunBySessionPRSHAAndHarness(_ context.Context, sessionID domain.SessionID, prURL, sha string, harness domain.ReviewerHarness) (domain.ReviewRun, bool, error) {
	for i := len(f.runs) - 1; i >= 0; i-- {
		if f.runs[i].SessionID == sessionID && f.runs[i].PRURL == prURL && f.runs[i].TargetSHA == sha && f.runs[i].Harness == harness {
			return f.runs[i], true, nil
		}
	}
	return domain.ReviewRun{}, false, nil
}
func (f *fakeStore) ListReviewRunsBySession(_ context.Context, _ domain.SessionID) ([]domain.ReviewRun, error) {
	f.listAllReviewRunHits++
	return f.runs, nil
}
func (f *fakeStore) ListActiveReviewRunsBySession(_ context.Context, sessionID domain.SessionID) ([]domain.ReviewRun, error) {
	out := make([]domain.ReviewRun, 0)
	for _, run := range f.runs {
		if run.SessionID == sessionID && run.Status.IsActive() {
			out = append(out, run)
		}
	}
	return out, nil
}
func (f *fakeStore) ListActiveReviewRuns(context.Context) ([]domain.ReviewRun, error) {
	out := make([]domain.ReviewRun, 0)
	for _, run := range f.runs {
		if run.Status.IsActive() {
			out = append(out, run)
		}
	}
	return out, nil
}

func (f *fakeStore) ListRecoverableChatReviews(context.Context) ([]domain.Review, error) {
	return f.recoverableReviews, f.recoverableReviewsErr
}

func (f *fakeStore) RecordReviewChatControllerError(_ context.Context, id, message string, _ time.Time) (bool, error) {
	if f.recoveryErrors == nil {
		f.recoveryErrors = make(map[string]string)
	}
	f.recoveryErrors[id] = message
	return true, nil
}

type fakeSessions struct {
	rec domain.SessionRecord
	ok  bool
}

func (f fakeSessions) GetSession(_ context.Context, _ domain.SessionID) (domain.SessionRecord, bool, error) {
	return f.rec, f.ok, nil
}

type fakePRs struct{ prs []domain.PullRequest }

func (f fakePRs) ListPRsBySession(_ context.Context, _ domain.SessionID) ([]domain.PullRequest, error) {
	return f.prs, nil
}

type fakeProjects struct {
	cfg  domain.ProjectConfig
	path string
}

func (f fakeProjects) GetProject(_ context.Context, id string) (domain.ProjectRecord, bool, error) {
	return domain.ProjectRecord{ID: id, Path: f.path, Config: f.cfg}, true, nil
}

type projectLookupFunc func(context.Context, string) (domain.ProjectRecord, bool, error)

func (f projectLookupFunc) GetProject(ctx context.Context, id string) (domain.ProjectRecord, bool, error) {
	return f(ctx, id)
}

type chatReviewAdapter struct{}

func (chatReviewAdapter) ReviewCommand(context.Context, ports.ReviewInvocation) (ports.ReviewCommandSpec, error) {
	return ports.ReviewCommandSpec{}, nil
}
func (chatReviewAdapter) ReviewMessage(_ context.Context, inv ports.ReviewInvocation) (string, error) {
	return inv.Prompt, nil
}
func (chatReviewAdapter) ReviewChatHarness() domain.AgentHarness { return domain.HarnessCodex }

type singleReviewerResolver struct{ reviewer ports.Reviewer }

func (r singleReviewerResolver) Reviewer(domain.ReviewerHarness) (ports.Reviewer, bool) {
	return r.reviewer, true
}

type sqliteReviewChatController struct {
	store   *sqlite.Store
	started *ReviewerChatStart
}

func (c sqliteReviewChatController) SupportsReviewChat(domain.AgentHarness) bool { return true }
func (c sqliteReviewChatController) PreflightReviewChat(context.Context, domain.AgentHarness, string) error {
	return nil
}
func (c sqliteReviewChatController) StartReviewChat(ctx context.Context, cfg ReviewerChatStart) (string, error) {
	if c.started != nil {
		*c.started = cfg
	}
	_, err := c.store.CreateReviewConversation(ctx, "review-conversation", cfg.ReviewID, cfg.ProjectID, cfg.WorkerID, time.Now().UTC())
	return "provider-conversation", err
}
func (c sqliteReviewChatController) RestoreReviewChat(ctx context.Context, cfg ReviewerChatStart) (string, error) {
	return c.StartReviewChat(ctx, cfg)
}
func (sqliteReviewChatController) SendReviewChat(context.Context, string, string, string) error {
	return nil
}
func (sqliteReviewChatController) ReviewChatAlive(string) bool                       { return true }
func (sqliteReviewChatController) InterruptReviewChat(context.Context, string) error { return nil }
func (sqliteReviewChatController) StopReviewChat(context.Context, string) error      { return nil }

type fakeLauncher struct {
	interfaceMode    domain.ReviewerInterfaceMode
	handle           string
	agentSessionID   string
	launchID         string
	alive            bool
	reusable         bool
	reusableSet      bool
	spawnErr         error
	notifyErr        error
	spawned          bool
	restored         bool
	spawnCount       int
	notified         bool
	cancelled        bool
	cancelErr        error
	aliveErr         error
	gotSpec          LaunchSpec
	gotHandle        string
	cancelledHandle  string
	cancelledHarness domain.ReviewerHarness
	destroyed        bool
	destroyedHandle  string
	destroyErr       error
	destroyErrCall   int
	destroyCalls     int
	specs            []LaunchSpec
	handles          []string
	aliveChecked     bool
	preflightErr     error
	preflighted      bool
	restoreFallback  bool
	spawnStarted     chan struct{}
	unblockSpawn     <-chan struct{}
	destroyCalled    chan string
	onSpawn          func(LaunchSpec)
	onRestore        func(LaunchSpec)
	onNotify         func(string, LaunchSpec)
	onAlive          func(context.Context) error
	// reportsActivity opts the fake's harness into the run lifecycle's
	// first-activity and idle rules.
	reportsActivity bool
	// killOnDestroy makes Destroy confirm the kill, as a real process-group
	// kill does.
	killOnDestroy bool
	// policyStale makes PolicyCurrent return false so tests can simulate a live
	// pane launched before a required launch-time policy change.
	policyStale bool
}

func (f *fakeLauncher) PolicyCurrent(context.Context, domain.ReviewerHarness, string, string) bool {
	return !f.policyStale
}

func (f *fakeLauncher) ReportsActivity(domain.ReviewerHarness) bool { return f.reportsActivity }

func (f *fakeLauncher) InterfaceMode(domain.ReviewerHarness) domain.ReviewerInterfaceMode {
	if f.interfaceMode == "" {
		return domain.ReviewerInterfaceTUI
	}
	return f.interfaceMode
}

func (f *fakeLauncher) Spawn(_ context.Context, spec LaunchSpec) (LaunchResult, error) {
	f.spawned = true
	f.spawnCount++
	f.gotSpec = spec
	f.specs = append(f.specs, spec)
	if f.onSpawn != nil {
		f.onSpawn(spec)
	}
	if f.spawnStarted != nil {
		close(f.spawnStarted)
	}
	if f.unblockSpawn != nil {
		<-f.unblockSpawn
	}
	if f.spawnErr != nil {
		return LaunchResult{}, f.spawnErr
	}
	if f.launchID == "" {
		f.launchID = spec.LaunchID
	}
	return LaunchResult{HandleID: f.handle, LaunchID: f.launchID, AgentSessionID: f.agentSessionID}, nil
}
func (f *fakeLauncher) RestoreTerminal(_ context.Context, spec LaunchSpec) (LaunchResult, error) {
	f.restored = true
	f.gotSpec = spec
	f.specs = append(f.specs, spec)
	if f.onRestore != nil {
		f.onRestore(spec)
	}
	if f.spawnErr != nil {
		return LaunchResult{}, f.spawnErr
	}
	if f.launchID == "" {
		f.launchID = spec.LaunchID
	}
	return LaunchResult{HandleID: f.handle, LaunchID: f.launchID, AgentSessionID: f.agentSessionID, NativeResumed: !f.restoreFallback}, nil
}
func (f *fakeLauncher) Notify(_ context.Context, handleID string, spec LaunchSpec) error {
	f.notified = true
	f.gotHandle = handleID
	f.gotSpec = spec
	f.handles = append(f.handles, handleID)
	f.specs = append(f.specs, spec)
	if f.onNotify != nil {
		f.onNotify(handleID, spec)
	}
	return f.notifyErr
}
func (f *fakeLauncher) Alive(ctx context.Context, _, _ string) (bool, error) {
	f.aliveChecked = true
	if f.onAlive != nil {
		if err := f.onAlive(ctx); err != nil {
			return false, err
		}
	}
	return f.alive || f.spawned || f.restored, f.aliveErr
}
func (f *fakeLauncher) Reusable(domain.ReviewerHarness) bool {
	if f.reusableSet {
		return f.reusable
	}
	return true
}
func (f *fakeLauncher) Cancel(_ context.Context, handleID string, harness domain.ReviewerHarness) error {
	f.cancelled = true
	f.cancelledHandle = handleID
	f.cancelledHarness = harness
	return f.cancelErr
}
func (f *fakeLauncher) Destroy(_ context.Context, handleID string) error {
	if f.killOnDestroy {
		f.alive, f.spawned, f.restored = false, false, false
	}
	f.destroyed = true
	f.destroyedHandle = handleID
	f.destroyCalls++
	if f.destroyCalled != nil {
		f.destroyCalled <- handleID
	}
	if f.destroyErr != nil && (f.destroyErrCall == 0 || f.destroyErrCall == f.destroyCalls) {
		return f.destroyErr
	}
	return nil
}
func (f *fakeLauncher) Preflight(_ context.Context, _ domain.ReviewerHarness, _ string, _ ...domain.ReviewerInterfaceMode) error {
	f.preflighted = true
	return f.preflightErr
}

func liveWorker() domain.SessionRecord {
	return domain.SessionRecord{
		ID:                "mer-1",
		ProjectID:         "mer",
		Kind:              domain.KindWorker,
		Harness:           domain.HarnessClaudeCode,
		Metadata:          domain.SessionMetadata{WorkspacePath: "/ws/mer-1"},
		AutoReviewEnabled: true,
		AutoInjectReview:  true,
		Activity: domain.Activity{
			State:          domain.ActivityIdle,
			LastActivityAt: time.Unix(-60, 0).UTC(),
		},
	}
}

func newEngineForTest(store Store, sessions Sessions, prs PRs, projects Projects, launcher Launcher) *Engine {
	ids := 0
	return New(Deps{
		Store: store, Sessions: sessions, PRs: prs, Projects: projects, Launcher: launcher,
		Clock: func() time.Time { return time.Unix(0, 0).UTC() },
		NewID: func() string { ids++; return "id-" + string(rune('0'+ids)) },
	})
}

func prAt(sha string) fakePRs {
	return fakePRs{prs: []domain.PullRequest{{URL: "https://github.com/o/r/pull/1", Number: 1, HeadSHA: sha}}}
}

func newSQLiteReviewStore(t *testing.T) *sqlite.Store {
	t.Helper()
	return sqlitetest.MustOpen(t)
}

func seedReviewWorker(t *testing.T, st *sqlite.Store, worker domain.SessionRecord) {
	t.Helper()
	ctx := context.Background()
	if err := st.UpsertProject(ctx, domain.ProjectRecord{
		ID:           string(worker.ProjectID),
		Path:         "/tmp/" + string(worker.ProjectID),
		RegisteredAt: time.Now().UTC().Truncate(time.Second),
	}); err != nil {
		t.Fatalf("seed project %s: %v", worker.ProjectID, err)
	}
	if _, err := st.CreateSession(ctx, worker); err != nil {
		t.Fatalf("create worker session: %v", err)
	}
}

// --- tests ---

func TestRecoverChatReviewersRequiresStoreRecoveryQuery(t *testing.T) {
	want := errors.New("recovery query unavailable")
	store := &fakeStore{recoverableReviewsErr: want}
	eng := newEngineForTest(store, fakeSessions{}, fakePRs{}, fakeProjects{}, &fakeLauncher{})

	if err := eng.RecoverChatReviewers(context.Background()); !errors.Is(err, want) {
		t.Fatalf("RecoverChatReviewers() error = %v, want %v", err, want)
	}
}

func TestReviewerOperationsWaitForStartupRecovery(t *testing.T) {
	for _, operation := range []string{"list", "auto_trigger"} {
		t.Run(operation, func(t *testing.T) {
			review := domain.Review{ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode,
				InterfaceMode: domain.ReviewerInterfaceChat, ReviewerHandleID: "chat-review:rev-1", ReviewerActivityState: domain.ActivityActive}
			store := &fakeStore{review: &review, recoverableReviews: []domain.Review{review}, runs: []domain.ReviewRun{{ID: "running", ReviewID: review.ID,
				SessionID: review.SessionID, Harness: review.Harness, Status: domain.ReviewRunRunning,
				PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha1"}}}
			launcher := &fakeLauncher{interfaceMode: domain.ReviewerInterfaceChat, handle: review.ReviewerHandleID}
			recovered := make(chan struct{})
			eng := New(Deps{Store: store, Sessions: fakeSessions{rec: liveWorker(), ok: true}, PRs: prAt("sha1"),
				Projects: fakeProjects{}, Launcher: launcher, ChatRecoveryDone: recovered,
				Clock: func() time.Time { return time.Unix(0, 0).UTC() }})
			call := func(ctx context.Context) error {
				if operation == "list" {
					_, err := eng.List(ctx, review.SessionID)
					return err
				}
				_, err := eng.TriggerWithOptions(ctx, review.SessionID, TriggerOptions{Source: domain.ReviewTriggerAuto})
				return err
			}
			ctx, cancel := context.WithTimeout(context.Background(), 25*time.Millisecond)
			defer cancel()
			if err := call(ctx); !errors.Is(err, context.DeadlineExceeded) || store.runs[0].Status != domain.ReviewRunRunning || launcher.aliveChecked {
				t.Fatalf("recovery was mistaken for exit: err=%v run=%+v aliveChecked=%v", err, store.runs[0], launcher.aliveChecked)
			}
			if err := eng.RecoverChatReviewers(context.Background()); err != nil {
				t.Fatal(err)
			}
			close(recovered)
			if err := call(context.Background()); err != nil || store.runs[0].Status != domain.ReviewRunRunning || launcher.spawned {
				t.Fatalf("recovered reviewer lost running pass: err=%v run=%+v spawned=%v", err, store.runs[0], launcher.spawned)
			}
		})
	}
}

func TestTriggerSpawnsNewReviewerAndRecordsRunAfterLaunch(t *testing.T) {
	store := &fakeStore{}
	launcher := &fakeLauncher{handle: "review-mer-1"}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{cfg: domain.ProjectConfig{Env: map[string]string{"PROJECT_TOKEN": "review-value"}}}, launcher)

	res, err := trigger(context.Background(), eng, "mer-1", "", domain.AgentConfig{})
	if err != nil {
		t.Fatalf("Trigger: %v", err)
	}
	if !res.Created || res.ReviewerHandleID != "review-mer-1" {
		t.Fatalf("result = %+v", res)
	}
	if !launcher.spawned || launcher.notified {
		t.Fatalf("expected spawn (no live reviewer): %+v", launcher)
	}
	if res.Run.TargetSHA != "sha1" || res.Run.Status != domain.ReviewRunRunning || res.Run.Harness != domain.ReviewerClaudeCode {
		t.Fatalf("run = %+v", res.Run)
	}
	if launcher.gotSpec.RunID != res.Run.ID || launcher.gotSpec.BatchID != res.Run.BatchID {
		t.Fatalf("launch spec ids = batch %q run %q, want batch %q run %q", launcher.gotSpec.BatchID, launcher.gotSpec.RunID, res.Run.BatchID, res.Run.ID)
	}
	if launcher.gotSpec.ProjectEnv["PROJECT_TOKEN"] != "review-value" {
		t.Fatal("review launch did not receive current project environment")
	}
	if len(store.runs) != 1 || store.review == nil || store.review.ReviewerHandleID != "review-mer-1" {
		t.Fatalf("persisted review=%+v runs=%+v", store.review, store.runs)
	}
}

// stubKiroEffortProbe replaces the Kiro CLI version probe for one test.
func stubKiroEffortProbe(t *testing.T, supported, known bool, version string) {
	t.Helper()
	original := kiroEffortProbe
	kiroEffortProbe = func(context.Context) (bool, bool, string) { return supported, known, version }
	t.Cleanup(func() { kiroEffortProbe = original })
}

func TestTriggerChecksPerPassKiroEffort(t *testing.T) {
	// Kiro only warns about an unknown level and runs at the model default, so
	// a per-pass level for a Kiro reviewer must fail before anything launches.
	stubKiroEffortProbe(t, true, true, "2.37.1")
	store := &fakeStore{}
	launcher := &fakeLauncher{handle: "review-mer-1"}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	_, err := trigger(context.Background(), eng, "mer-1", domain.ReviewerKiro, domain.AgentConfig{Effort: "hihg"})
	if !errors.Is(err, ErrInvalid) || !strings.Contains(err.Error(), `effort "hihg" is not a Kiro level`) {
		t.Fatalf("Trigger error = %v, want ErrInvalid naming the Kiro levels", err)
	}
	if launcher.spawned || len(store.runs) != 0 {
		t.Fatalf("rejected trigger launched=%v runs=%d, want nothing started", launcher.spawned, len(store.runs))
	}

	res, err := trigger(context.Background(), eng, "mer-1", domain.ReviewerKiro, domain.AgentConfig{Effort: "high"})
	if err != nil || !launcher.spawned || launcher.gotSpec.AgentConfig.Effort != "high" {
		t.Fatalf("Trigger high = %+v, %v, spawned=%v effort=%q; want a Kiro pass at high", res, err, launcher.spawned, launcher.gotSpec.AgentConfig.Effort)
	}
}

func TestTriggerRefusesPerPassKiroEffortOnCLIWithoutEffort(t *testing.T) {
	// Kiro CLI before 2.6 has no `chat --effort`, and the reviewer adapter drops
	// the level there. A level the pass asked for must fail the trigger, as it
	// fails a Kiro worker spawn, instead of running at the model default (#9356).
	stubKiroEffortProbe(t, false, true, "2.5.0")
	store := &fakeStore{}
	launcher := &fakeLauncher{handle: "review-mer-1"}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	_, err := trigger(context.Background(), eng, "mer-1", domain.ReviewerKiro, domain.AgentConfig{Effort: "high"})
	if !errors.Is(err, ErrInvalid) || !strings.Contains(err.Error(), "Kiro CLI 2.5.0 has no --effort; it needs 2.6.0 or newer") {
		t.Fatalf("Trigger error = %v, want ErrInvalid naming the minimum version", err)
	}
	if launcher.spawned || len(store.runs) != 0 {
		t.Fatalf("rejected trigger launched=%v runs=%d, want nothing started", launcher.spawned, len(store.runs))
	}

	// A pass without its own level still runs: inherited levels are dropped by
	// the adapter on such a CLI, as before.
	if _, err := trigger(context.Background(), eng, "mer-1", domain.ReviewerKiro, domain.AgentConfig{}); err != nil || !launcher.spawned {
		t.Fatalf("Trigger without effort = %v, spawned=%v; want the pass to run", err, launcher.spawned)
	}
}

func TestTriggerLeavesPerPassKiroEffortToTheCLIWhenTheVersionIsUnknown(t *testing.T) {
	stubKiroEffortProbe(t, false, false, "")
	store := &fakeStore{}
	launcher := &fakeLauncher{handle: "review-mer-1"}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, launcher)
	if _, err := trigger(context.Background(), eng, "mer-1", domain.ReviewerKiro, domain.AgentConfig{Effort: "high"}); err != nil || launcher.gotSpec.AgentConfig.Effort != "high" {
		t.Fatalf("Trigger = %v, effort=%q; want the pass to run at high", err, launcher.gotSpec.AgentConfig.Effort)
	}
}

func TestTriggerDoesNotProbeKiroForOtherReviewers(t *testing.T) {
	probes := 0
	original := kiroEffortProbe
	kiroEffortProbe = func(context.Context) (bool, bool, string) { probes++; return false, true, "2.5.0" }
	t.Cleanup(func() { kiroEffortProbe = original })
	store := &fakeStore{}
	launcher := &fakeLauncher{handle: "review-mer-1"}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, launcher)
	if _, err := trigger(context.Background(), eng, "mer-1", domain.ReviewerCodex, domain.AgentConfig{Effort: "high"}); err != nil || probes != 0 {
		t.Fatalf("Codex trigger = %v with %d Kiro probes, want it to run without probing", err, probes)
	}
}

func TestTriggerPersistsChatModeBeforeCreatingReviewerConversation(t *testing.T) {
	ctx := context.Background()
	store := newSQLiteReviewStore(t)
	worker := liveWorker()
	seedReviewWorker(t, store, worker)
	var started ReviewerChatStart
	chat := sqliteReviewChatController{store: store, started: &started}
	launcher := NewLauncher(singleReviewerResolver{reviewer: chatReviewAdapter{}}, &fakeRuntime{}, t.TempDir(), WithReviewerChat(chat))
	eng := newEngineForTest(store, fakeSessions{rec: worker, ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	result, err := trigger(ctx, eng, worker.ID, domain.ReviewerCodex, domain.AgentConfig{Model: "gpt-6-sol", Effort: "high"})
	if err != nil {
		t.Fatalf("Trigger: %v", err)
	}
	if started.BatchID == "" || started.BatchID != result.Run.BatchID {
		t.Fatalf("reviewer batch = %q, want %q", started.BatchID, result.Run.BatchID)
	}
	if started.Model != "gpt-6-sol" || started.Effort != "high" {
		t.Fatalf("reviewer Chat config: model=%q effort=%q", started.Model, started.Effort)
	}
	review, ok, err := store.GetReviewBySessionAndHarness(ctx, worker.ID, domain.ReviewerCodex)
	if err != nil || !ok {
		t.Fatalf("GetReviewBySessionAndHarness: ok=%v err=%v", ok, err)
	}
	if review.InterfaceMode != domain.ReviewerInterfaceChat {
		t.Fatalf("interface mode = %q, want chat", review.InterfaceMode)
	}
	if _, err := store.ConversationForReview(ctx, review.ID); err != nil {
		t.Fatalf("ConversationForReview: %v", err)
	}
}

func TestTriggerCanChooseTerminalForChatCapableReviewer(t *testing.T) {
	store := &fakeStore{}
	launcher := &fakeLauncher{interfaceMode: domain.ReviewerInterfaceChat, handle: "review-mer-1"}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	res, err := triggerWithSourceAndMode(context.Background(), eng, "mer-1", domain.ReviewerCodex, domain.AgentConfig{}, domain.ReviewTriggerManual, domain.ReviewerInterfaceTUI)
	if err != nil {
		t.Fatalf("TriggerWithSourceAndMode: %v", err)
	}
	if !res.Created || launcher.gotSpec.InterfaceMode != domain.ReviewerInterfaceTUI || store.review.InterfaceMode != domain.ReviewerInterfaceTUI {
		t.Fatalf("terminal mode was not launched and persisted: result=%+v spec=%+v review=%+v", res, launcher.gotSpec, store.review)
	}
}

func TestTriggerRejectsChatForTerminalOnlyReviewer(t *testing.T) {
	eng := newEngineForTest(&fakeStore{}, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, &fakeLauncher{})
	if _, err := triggerWithSourceAndMode(context.Background(), eng, "mer-1", "", domain.AgentConfig{}, domain.ReviewTriggerManual, domain.ReviewerInterfaceChat); !errors.Is(err, ErrInvalid) {
		t.Fatalf("TriggerWithSourceAndMode error = %v, want invalid", err)
	}
}

func TestTriggerRefusesWalledWorker(t *testing.T) {
	worker := liveWorker()
	worker.Metadata.WorkspacePath = "/m/.orchestrator-sandbox/p/mer-1"
	launcher := &fakeLauncher{}
	eng := newEngineForTest(&fakeStore{}, fakeSessions{rec: worker, ok: true}, prAt("sha1"), fakeProjects{}, launcher)
	if _, err := trigger(context.Background(), eng, "mer-1", "", domain.AgentConfig{}); !errors.Is(err, ports.ErrWalledUnsupported) || launcher.spawned {
		t.Fatalf("err = %v spawned = %v", err, launcher.spawned)
	}
}

func TestTriggerRejectsUnsupportedChatWithoutDestroyingOtherReviewer(t *testing.T) {
	old := domain.Review{ID: "rev-codex", SessionID: "mer-1", Harness: domain.ReviewerCodex, ReviewerHandleID: "codex-pane", InterfaceMode: domain.ReviewerInterfaceChat}
	store := &fakeStore{review: &old, reviews: map[domain.ReviewerHarness]domain.Review{domain.ReviewerCodex: old}, runs: []domain.ReviewRun{{ID: "run-1", SessionID: "mer-1", Harness: domain.ReviewerCodex, Status: domain.ReviewRunRunning}}}
	launcher := &fakeLauncher{alive: true}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, launcher)
	_, err := triggerWithSourceAndMode(context.Background(), eng, "mer-1", domain.ReviewerClaudeCode, domain.AgentConfig{}, domain.ReviewTriggerManual, domain.ReviewerInterfaceChat)
	if !errors.Is(err, ErrInvalid) {
		t.Fatalf("error = %v, want invalid", err)
	}
	if launcher.destroyed || store.runs[0].Status != domain.ReviewRunRunning || store.reviews[domain.ReviewerCodex].ReviewerHandleID != old.ReviewerHandleID {
		t.Fatalf("invalid request changed active reviewer: launcher=%+v review=%+v runs=%+v", launcher, store.reviews[domain.ReviewerCodex], store.runs)
	}
}

func TestTriggerFailedModeSwitchRestoresPreviousConversationAndPane(t *testing.T) {
	for _, tt := range []struct {
		name string
		old  domain.Review
		next domain.ReviewerInterfaceMode
	}{
		{name: "chat to terminal", old: domain.Review{ReviewerHandleID: "review-chat:rev-1", AgentSessionID: "conv-1", InterfaceMode: domain.ReviewerInterfaceChat, ProviderConversationID: "conv-1", ControllerGeneration: "generation-1"}, next: domain.ReviewerInterfaceTUI},
		{name: "terminal to chat", old: domain.Review{ReviewerHandleID: "terminal-pane", AgentSessionID: "native-1", InterfaceMode: domain.ReviewerInterfaceTUI}, next: domain.ReviewerInterfaceChat},
	} {
		t.Run(tt.name, func(t *testing.T) {
			old := tt.old
			old.ID, old.SessionID, old.Harness = "rev-1", "mer-1", domain.ReviewerCodex
			store := &fakeStore{review: &old, reviews: map[domain.ReviewerHarness]domain.Review{domain.ReviewerCodex: old}, runs: []domain.ReviewRun{{ID: "run-1", ReviewID: old.ID, SessionID: "mer-1", Harness: domain.ReviewerCodex, PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha1", Status: domain.ReviewRunRunning}}}
			launcher := &fakeLauncher{interfaceMode: domain.ReviewerInterfaceChat, alive: true, spawnErr: errors.New("launch failed")}
			eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, launcher)
			if _, err := triggerWithSourceAndMode(context.Background(), eng, "mer-1", domain.ReviewerCodex, domain.AgentConfig{}, domain.ReviewTriggerManual, tt.next); err == nil {
				t.Fatal("expected launch failure")
			}
			if launcher.destroyed || store.runs[0].Status != domain.ReviewRunRunning {
				t.Fatalf("failed switch stopped prior run: launcher=%+v runs=%+v", launcher, store.runs)
			}
			got := store.reviews[domain.ReviewerCodex]
			if got.InterfaceMode != old.InterfaceMode || got.ReviewerHandleID != old.ReviewerHandleID || got.AgentSessionID != old.AgentSessionID || got.ProviderConversationID != old.ProviderConversationID || got.ControllerGeneration != old.ControllerGeneration || got.ReviewerLaunchID != old.ReviewerLaunchID {
				t.Fatalf("previous launch was not restored: got=%+v want=%+v", got, old)
			}
		})
	}
}

func TestTriggerFailedPreviousPaneTeardownRestoresOldSurface(t *testing.T) {
	old := domain.Review{ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerCodex,
		ReviewerHandleID: "terminal-pane", AgentSessionID: "native-1", InterfaceMode: domain.ReviewerInterfaceTUI}
	store := &fakeStore{review: &old, reviews: map[domain.ReviewerHarness]domain.Review{domain.ReviewerCodex: old},
		runs: []domain.ReviewRun{{ID: "run-1", ReviewID: old.ID, SessionID: "mer-1", Harness: domain.ReviewerCodex,
			PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha1", Status: domain.ReviewRunRunning}}}
	launcher := &fakeLauncher{interfaceMode: domain.ReviewerInterfaceChat, alive: true,
		handle: "review-chat:rev-1", destroyErr: errors.New("old pane still alive"), destroyErrCall: 1}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, launcher)
	if _, err := triggerWithSourceAndMode(context.Background(), eng, "mer-1", domain.ReviewerCodex, domain.AgentConfig{}, domain.ReviewTriggerManual, domain.ReviewerInterfaceChat); err == nil {
		t.Fatal("expected previous pane teardown failure")
	}
	got := store.reviews[domain.ReviewerCodex]
	if got.InterfaceMode != old.InterfaceMode || got.ReviewerHandleID != old.ReviewerHandleID || got.AgentSessionID != old.AgentSessionID || launcher.destroyCalls != 2 {
		t.Fatalf("failed teardown lost previous reviewer or replacement cleanup: review=%+v launcher=%+v", got, launcher)
	}
}

func TestTriggerFailedDeferredReviewerNotificationRestoresPreviousSurface(t *testing.T) {
	old := domain.Review{ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerCodex,
		ReviewerHandleID: "chat-pane", AgentSessionID: "conv-1", InterfaceMode: domain.ReviewerInterfaceChat,
		ProviderConversationID: "conv-1", ControllerGeneration: "generation-1"}
	store := &fakeStore{review: &old, reviews: map[domain.ReviewerHarness]domain.Review{domain.ReviewerCodex: old},
		runs: []domain.ReviewRun{{ID: "run-1", ReviewID: old.ID, SessionID: "mer-1", Harness: domain.ReviewerCodex,
			PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha1", Status: domain.ReviewRunRunning}}}
	launcher := &fakeLauncher{interfaceMode: domain.ReviewerInterfaceChat, alive: true, handle: "replacement-pane",
		notifyErr: errors.New("replacement prompt failed")}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, launcher)
	if _, err := triggerWithSourceAndMode(context.Background(), eng, "mer-1", domain.ReviewerCodex, domain.AgentConfig{}, domain.ReviewTriggerManual, domain.ReviewerInterfaceTUI); err == nil {
		t.Fatal("expected deferred notification failure")
	}
	got := store.reviews[domain.ReviewerCodex]
	if got.InterfaceMode != old.InterfaceMode || got.ReviewerHandleID != old.ReviewerHandleID || got.ProviderConversationID != old.ProviderConversationID || got.ControllerGeneration != "" || got.ReviewerActivityState != domain.ActivityExited {
		t.Fatalf("previous surface was not restored: got=%+v want=%+v", got, old)
	}
	if launcher.destroyCalls != 2 || store.runs[0].Status != domain.ReviewRunFailed {
		t.Fatalf("replacement cleanup or run failure missing: launcher=%+v runs=%+v", launcher, store.runs)
	}
}

func TestTriggerFallsBackWhenPersistedChatIsUnavailable(t *testing.T) {
	old := domain.Review{ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerCodex, InterfaceMode: domain.ReviewerInterfaceChat, ProviderConversationID: "conv-1", AgentSessionID: "conv-1"}
	store := &fakeStore{review: &old, reviews: map[domain.ReviewerHarness]domain.Review{domain.ReviewerCodex: old}}
	launcher := &fakeLauncher{handle: "terminal-pane"}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, launcher)
	res, err := triggerWithSourceAndMode(context.Background(), eng, "mer-1", domain.ReviewerCodex, domain.AgentConfig{}, domain.ReviewTriggerManual, "")
	if err != nil {
		t.Fatalf("TriggerWithSourceAndMode: %v", err)
	}
	if !res.Created || launcher.gotSpec.InterfaceMode != domain.ReviewerInterfaceTUI || launcher.gotSpec.AgentSessionID != "" || store.review.InterfaceMode != domain.ReviewerInterfaceTUI {
		t.Fatalf("persisted Chat was not downgraded: result=%+v spec=%+v review=%+v", res, launcher.gotSpec, store.review)
	}
}

func TestAutoTriggerHealsUnavailableChatWithoutRereviewingApprovedCommit(t *testing.T) {
	old := domain.Review{ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerCodex,
		ReviewerHandleID: "review-chat:rev-1", InterfaceMode: domain.ReviewerInterfaceChat,
		ProviderConversationID: "conv-1", AgentSessionID: "conv-1"}
	store := &fakeStore{review: &old, reviews: map[domain.ReviewerHarness]domain.Review{domain.ReviewerCodex: old},
		runs: []domain.ReviewRun{{ID: "run-1", ReviewID: old.ID, SessionID: "mer-1", Harness: domain.ReviewerCodex,
			PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha1", Status: domain.ReviewRunCompleted, Verdict: domain.VerdictApproved}}}
	launcher := &fakeLauncher{}
	worker := liveWorker()
	worker.ReviewerHarness = domain.ReviewerCodex
	eng := newEngineForTest(store, fakeSessions{rec: worker, ok: true}, prAt("sha1"), fakeProjects{}, launcher)
	res, err := triggerWithSourceAndMode(context.Background(), eng, worker.ID, "", domain.AgentConfig{}, domain.ReviewTriggerAuto, "")
	if err != nil {
		t.Fatalf("automatic trigger: %v", err)
	}
	if res.Created || launcher.spawned || store.review.InterfaceMode != domain.ReviewerInterfaceTUI || store.review.ReviewerHandleID != "" || store.review.AgentSessionID != "" || store.review.ProviderConversationID != "" {
		t.Fatalf("automatic fallback should only heal the stored surface: result=%+v review=%+v launcher=%+v", res, store.review, launcher)
	}
}

func TestTriggerKeepsOldReviewerUntilReplacementStarts(t *testing.T) {
	old := domain.Review{ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerCodex, ReviewerHandleID: "review-chat:rev-1", InterfaceMode: domain.ReviewerInterfaceChat}
	store := &fakeStore{
		review:  &old,
		reviews: map[domain.ReviewerHarness]domain.Review{domain.ReviewerCodex: old},
		runs:    []domain.ReviewRun{{ID: "run-1", ReviewID: old.ID, SessionID: "mer-1", Harness: domain.ReviewerCodex, PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha1", Status: domain.ReviewRunRunning}},
	}
	launcher := &fakeLauncher{interfaceMode: domain.ReviewerInterfaceChat, alive: true, handle: "review-mer-1"}
	launcher.onSpawn = func(LaunchSpec) {
		if launcher.destroyed {
			t.Fatal("old reviewer was destroyed before replacement launched")
		}
	}
	launcher.onNotify = func(_ string, _ LaunchSpec) {
		if !launcher.destroyed {
			t.Fatal("replacement reviewer received work before old reviewer was destroyed")
		}
	}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, launcher)
	res, err := triggerWithSourceAndMode(context.Background(), eng, "mer-1", domain.ReviewerCodex, domain.AgentConfig{}, domain.ReviewTriggerManual, domain.ReviewerInterfaceTUI)
	if err != nil {
		t.Fatalf("TriggerWithSourceAndMode: %v", err)
	}
	if !res.Created || launcher.gotSpec.InterfaceMode != domain.ReviewerInterfaceTUI || store.review.InterfaceMode != domain.ReviewerInterfaceTUI {
		t.Fatalf("terminal replacement not durable: result=%+v spec=%+v review=%+v", res, launcher.gotSpec, store.review)
	}
	if len(launcher.specs) == 0 || !launcher.specs[0].DeferInitialMessage {
		t.Fatalf("surface replacement should start idle until the old reviewer is stopped: %+v", launcher.specs)
	}
	if !launcher.destroyed || launcher.destroyedHandle != old.ReviewerHandleID {
		t.Fatalf("old reviewer was not destroyed after replacement launch: %+v", launcher)
	}
}

func TestTriggerChatDoesNotResumeTerminalNativeSession(t *testing.T) {
	old := domain.Review{
		ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerCodex,
		ReviewerHandleID: "review-mer-1", AgentSessionID: "tui-native-id",
		InterfaceMode: domain.ReviewerInterfaceTUI,
	}
	store := &fakeStore{
		review:  &old,
		reviews: map[domain.ReviewerHarness]domain.Review{domain.ReviewerCodex: old},
		runs:    []domain.ReviewRun{{ID: "run-1", ReviewID: old.ID, SessionID: "mer-1", Harness: domain.ReviewerCodex, PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha1", Status: domain.ReviewRunRunning}},
	}
	launcher := &fakeLauncher{interfaceMode: domain.ReviewerInterfaceChat, alive: true, handle: "review-chat:rev-1"}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, launcher)
	if _, err := triggerWithSourceAndMode(context.Background(), eng, "mer-1", domain.ReviewerCodex, domain.AgentConfig{}, domain.ReviewTriggerManual, domain.ReviewerInterfaceChat); err != nil {
		t.Fatalf("switch to Chat: %v", err)
	}
	if launcher.gotSpec.AgentSessionID != "" || launcher.gotSpec.ProviderConversationID != "" {
		t.Fatalf("Chat inherited Terminal identity: %+v", launcher.gotSpec)
	}
	if len(store.agentSessionUpdates) == 0 || store.agentSessionUpdates[0].agentSessionID != "" {
		t.Fatalf("Terminal identity was not cleared before Chat launch: %+v", store.agentSessionUpdates)
	}
}

func TestTriggerPreservesHookOwnedActivityStateAfterLaunch(t *testing.T) {
	store := &fakeStore{}
	launcher := &fakeLauncher{
		handle:         "review-mer-1",
		agentSessionID: "native-review-1",
		launchID:       "launch-1",
		onSpawn: func(LaunchSpec) {
			// Simulate a fast reviewer whose stop hook wins the race while Spawn
			// is still unwinding.
			store.mutateReview(domain.ReviewerClaudeCode, func(review *domain.Review) {
				review.ReviewerActivityState = domain.ActivityIdle
			})
		},
	}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	res, err := trigger(context.Background(), eng, "mer-1", "", domain.AgentConfig{})
	if err != nil {
		t.Fatalf("Trigger: %v", err)
	}
	if !res.Created {
		t.Fatalf("result = %+v, want created review run", res)
	}
	if store.review == nil {
		t.Fatal("review row not persisted")
	}
	if store.review.ReviewerHandleID != "review-mer-1" || store.review.AgentSessionID != "native-review-1" {
		t.Fatalf("review metadata = %+v, want launched reviewer metadata", store.review)
	}
	if store.review.ReviewerLaunchID != "launch-1" {
		t.Fatalf("review launch id = %q, want launch-1", store.review.ReviewerLaunchID)
	}
	if store.review.ReviewerActivityState != domain.ActivityIdle {
		t.Fatalf("review activity state = %q, want idle hook state preserved", store.review.ReviewerActivityState)
	}
}

func TestTriggerClaimsNewLaunchBeforeSpawnHooksWithFencedStore(t *testing.T) {
	ctx := context.Background()
	st := newSQLiteReviewStore(t)
	worker := liveWorker()
	seedReviewWorker(t, st, worker)
	now := time.Now().UTC().Truncate(time.Second)
	if err := st.UpsertReview(ctx, domain.Review{
		ID:                    "rev-1",
		SessionID:             worker.ID,
		ProjectID:             worker.ProjectID,
		Harness:               domain.ReviewerClaudeCode,
		PRURL:                 "https://github.com/o/r/pull/1",
		ReviewerHandleID:      "",
		AgentSessionID:        "native-old",
		ReviewerLaunchID:      "launch-old",
		ReviewerActivityState: domain.ActivityActive,
		CreatedAt:             now,
		UpdatedAt:             now,
	}); err != nil {
		t.Fatalf("upsert existing review: %v", err)
	}
	launcher := &fakeLauncher{
		handle:         "review-mer-1",
		agentSessionID: "native-review-2",
		onSpawn: func(spec LaunchSpec) {
			updated, err := st.UpdateReviewActivity(ctx, spec.ReviewSessionID, domain.ActivityIdle, "native-review-2", spec.LaunchID)
			if err != nil {
				t.Fatalf("spawn hook update: %v", err)
			}
			if !updated {
				t.Fatal("spawn hook update rejected before launch completed")
			}
		},
	}
	eng := newEngineForTest(st, fakeSessions{rec: worker, ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	res, err := trigger(ctx, eng, worker.ID, "", domain.AgentConfig{})
	if err != nil {
		t.Fatalf("Trigger: %v", err)
	}
	if !res.Created {
		t.Fatalf("result = %+v, want created review run", res)
	}
	got, ok, err := st.GetReviewBySessionAndHarness(ctx, worker.ID, domain.ReviewerClaudeCode)
	if err != nil || !ok {
		t.Fatalf("get persisted review: ok=%v err=%v", ok, err)
	}
	if got.ReviewerLaunchID == "launch-old" || got.ReviewerLaunchID == "" {
		t.Fatalf("review launch id = %q, want claimed replacement generation", got.ReviewerLaunchID)
	}
	if got.ReviewerActivityState != domain.ActivityIdle || got.AgentSessionID != "native-review-2" || got.ReviewerHandleID != "review-mer-1" {
		t.Fatalf("persisted review = %+v", got)
	}
}

func TestRestoreReviewerNoopsWithoutReviewHistory(t *testing.T) {
	store := &fakeStore{}
	launcher := &fakeLauncher{handle: "review-mer-1"}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	res, err := eng.RestoreReviewer(context.Background(), "mer-1")
	if err != nil {
		t.Fatalf("RestoreReviewer: %v", err)
	}
	if res.Restored || launcher.restored {
		t.Fatalf("expected no reviewer restore without review history: res=%+v launcher=%+v", res, launcher)
	}
}

func TestRestoreReviewerRestoresDeadReviewerFromHistory(t *testing.T) {
	store := &fakeStore{
		review: &domain.Review{ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerCodex, ReviewerHandleID: "review-mer-1"},
		runs:   []domain.ReviewRun{{ID: "run-1", ReviewID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerCodex, PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha1", Status: domain.ReviewRunCompleted, Verdict: domain.VerdictApproved}},
	}
	launcher := &fakeLauncher{alive: false, handle: "review-mer-1"}
	worker := liveWorker()
	worker.ReviewerHarness = domain.ReviewerCodex
	eng := newEngineForTest(store, fakeSessions{rec: worker, ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	res, err := eng.RestoreReviewer(context.Background(), "mer-1")
	if err != nil {
		t.Fatalf("RestoreReviewer: %v", err)
	}
	if !res.Restored || res.ReviewerHandleID != "review-mer-1" || !launcher.restored {
		t.Fatalf("expected reviewer terminal restore: res=%+v launcher=%+v", res, launcher)
	}
	if launcher.gotSpec.ProjectID != "mer" || launcher.gotSpec.WorkerID != "mer-1" || launcher.gotSpec.Harness != domain.ReviewerCodex {
		t.Fatalf("restore spec = %+v", launcher.gotSpec)
	}
	if len(launcher.gotSpec.PreviousRuns) != 1 || launcher.gotSpec.PreviousRuns[0].ID != "run-1" {
		t.Fatalf("previous runs passed to restore = %+v", launcher.gotSpec.PreviousRuns)
	}
	if store.review.ReviewerHandleID != "review-mer-1" {
		t.Fatalf("stored reviewer handle = %q", store.review.ReviewerHandleID)
	}
}

func TestRestoreOpenCode2ReviewerPreservesSameModelConversation(t *testing.T) {
	const model = "opencode-go/deepseek-v4.1-flash"
	for _, tc := range []struct {
		name      string
		next      string
		fallback  bool
		wantNew   bool
		admission string
	}{
		{name: "same model", next: model},
		{name: "changed model", next: "opencode-go/kimi-k3.2-flash", wantNew: true},
		{name: "native restore unavailable", next: model, fallback: true, wantNew: true},
		{name: "retry after failed project lookup", next: model, admission: "project"},
		{name: "retry after concurrent harness install", next: model, admission: "harness"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			worker := liveWorker()
			const harness = domain.ReviewerOpenCodeV2
			store := &fakeStore{
				review: &domain.Review{ID: "rev-1", SessionID: worker.ID, Harness: harness,
					AgentSessionID: "native-review", ReviewerLaunchID: "old-launch"},
				runs: []domain.ReviewRun{{ID: "old-run", ReviewID: "rev-1", SessionID: worker.ID, Harness: harness,
					LaunchID: "old-launch", ReviewerModel: model, PRURL: "https://github.com/o/r/pull/1", TargetSHA: "old-head",
					Status: domain.ReviewRunCompleted, Verdict: domain.VerdictApproved}},
			}
			project := fakeProjects{cfg: domain.ProjectConfig{Reviewers: []domain.ReviewerConfig{{Harness: harness}}}}
			launcher := &fakeLauncher{handle: "review-pane", restoreFallback: tc.fallback}
			engine := newEngineForTest(store, fakeSessions{rec: worker, ok: true}, prAt("sha1"), project, launcher)
			engine.openCodeDefaultModel = func(context.Context, domain.ProjectID) string { return tc.next }
			if tc.admission != "" {
				store.review.RestoredReviewerModel = model
				projectErr := errors.New("project lookup failed")
				wantErr := projectErr
				if tc.admission == "project" {
					lookups := 0
					engine.projects = projectLookupFunc(func(ctx context.Context, id string) (domain.ProjectRecord, bool, error) {
						lookups++
						if lookups == 3 {
							return domain.ProjectRecord{}, false, projectErr
						}
						return project.GetProject(ctx, id)
					})
				} else {
					engine.harnessUse = harnessGateFunc(func(domain.AgentHarness) (func(), bool) { return nil, false })
					wantErr = ErrHarnessInstallActive
				}
				_, err := engine.RestoreReviewer(t.Context(), worker.ID)
				if !errors.Is(err, wantErr) {
					t.Fatalf("restore error = %v, want %v", err, wantErr)
				}
				if launcher.restored || store.review.ReviewerLaunchID != "old-launch" ||
					store.review.AgentSessionID != "native-review" || store.review.RestoredReviewerModel != model {
					t.Fatalf("failed admission changed the reviewer: %+v", store.review)
				}
				engine.projects = project
				engine.harnessUse = nil
			}
			restored, err := engine.RestoreReviewer(t.Context(), worker.ID)
			if err != nil || !restored.Restored || launcher.gotSpec.AgentSessionID != "native-review" ||
				store.review.ReviewerLaunchID == "old-launch" {
				t.Fatalf("restore = %+v, err = %v, spec = %+v", restored, err, launcher.gotSpec)
			}
			launcher.launchID = ""
			result, err := engine.TriggerWithOptions(t.Context(), worker.ID, TriggerOptions{Harness: harness, Source: domain.ReviewTriggerAuto})
			if err != nil || !result.Created || launcher.spawned != tc.wantNew || launcher.notified == tc.wantNew {
				t.Fatalf("auto-review created = %v, spawned = %v, notified = %v, err = %v", result.Created, launcher.spawned, launcher.notified, err)
			}
			if tc.wantNew && launcher.gotSpec.AgentSessionID != "" {
				t.Fatalf("replacement resumed %q", launcher.gotSpec.AgentSessionID)
			}
			if !tc.wantNew && (launcher.gotSpec.AgentSessionID != "native-review" || result.Run.ReviewerModel != model) {
				t.Fatalf("reused review session = %q, run model = %q", launcher.gotSpec.AgentSessionID, result.Run.ReviewerModel)
			}
		})
	}
}

func TestRestoreReviewerFallsBackFromUnavailableChat(t *testing.T) {
	old := domain.Review{ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerCodex,
		InterfaceMode: domain.ReviewerInterfaceChat, ProviderConversationID: "conv-1", AgentSessionID: "conv-1"}
	store := &fakeStore{review: &old, reviews: map[domain.ReviewerHarness]domain.Review{domain.ReviewerCodex: old}, runs: []domain.ReviewRun{{ID: "run-1", ReviewID: old.ID, SessionID: old.SessionID, Harness: old.Harness, Status: domain.ReviewRunRunning}}}
	launcher := &fakeLauncher{handle: "terminal-pane"}
	worker := liveWorker()
	worker.ReviewerHarness = domain.ReviewerCodex
	eng := newEngineForTest(store, fakeSessions{rec: worker, ok: true}, prAt("sha1"), fakeProjects{}, launcher)
	if _, err := eng.RestoreReviewer(context.Background(), worker.ID); err != nil {
		t.Fatalf("RestoreReviewer: %v", err)
	}
	if len(store.settledReviewIDs) != 1 || store.settledReviewIDs[0] != old.ID {
		t.Fatal("unavailable Chat work was not settled")
	}
	if store.runs[0].Status != domain.ReviewRunFailed || store.runs[0].FailureReason != domain.ReviewFailureProcessExited {
		t.Fatalf("unavailable Chat left the review run %+v, want failed process_exited", store.runs[0])
	}
	if !launcher.restored || launcher.gotSpec.InterfaceMode != domain.ReviewerInterfaceTUI || launcher.gotSpec.AgentSessionID != "" || launcher.gotSpec.RequireNativeHistory || store.review.InterfaceMode != domain.ReviewerInterfaceTUI {
		t.Fatalf("unavailable Chat was not restored as Terminal: spec=%+v review=%+v", launcher.gotSpec, store.review)
	}
}

func TestRestoreReviewerFailsRunningRunWhenNativeConversationIsUnavailable(t *testing.T) {
	store := &fakeStore{
		review: &domain.Review{
			ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode,
			ReviewerHandleID: "review-mer-1", AgentSessionID: "missing-native",
		},
		runs: []domain.ReviewRun{{
			ID: "run-1", ReviewID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode,
			PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha1", Status: domain.ReviewRunRunning,
		}},
	}
	launcher := &fakeLauncher{alive: false, handle: "review-mer-1", restoreFallback: true}
	worker := liveWorker()
	worker.ReviewerHarness = domain.ReviewerClaudeCode
	eng := newEngineForTest(store, fakeSessions{rec: worker, ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	res, err := eng.RestoreReviewer(context.Background(), "mer-1")
	if err != nil {
		t.Fatalf("RestoreReviewer: %v", err)
	}
	if !res.Restored || res.ReviewerHandleID != "review-mer-1" {
		t.Fatalf("restore result = %+v", res)
	}
	if got := store.runs[0]; got.Status != domain.ReviewRunFailed || got.FailureReason != domain.ReviewFailureProcessExited || !got.FailureReason.AutoRetryable() {
		t.Fatalf("run after fresh fallback = %+v, want retryable failure", got)
	}
	if store.review.ReviewerHandleID != "review-mer-1" {
		t.Fatalf("fresh idle reviewer handle = %q", store.review.ReviewerHandleID)
	}
}

func TestRestoreReviewerPreservesHookOwnedActivityStateAfterRestore(t *testing.T) {
	store := &fakeStore{
		review: &domain.Review{
			ID:                    "rev-1",
			SessionID:             "mer-1",
			Harness:               domain.ReviewerCodex,
			ReviewerHandleID:      "stale-pane",
			AgentSessionID:        "native-review-1",
			ReviewerActivityState: domain.ActivityIdle,
		},
		runs: []domain.ReviewRun{{
			ID: "run-1", ReviewID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerCodex,
			PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha1", Status: domain.ReviewRunCompleted, Verdict: domain.VerdictApproved,
		}},
	}
	launcher := &fakeLauncher{
		alive:          false,
		handle:         "review-mer-1",
		agentSessionID: "native-review-2",
		onRestore: func(LaunchSpec) {
			// Simulate the relaunched reviewer reporting newer activity before the
			// restore finalization writes handle/native-id metadata.
			store.mutateReview(domain.ReviewerCodex, func(review *domain.Review) {
				review.ReviewerActivityState = domain.ActivityActive
			})
		},
	}
	worker := liveWorker()
	worker.ReviewerHarness = domain.ReviewerCodex
	eng := newEngineForTest(store, fakeSessions{rec: worker, ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	res, err := eng.RestoreReviewer(context.Background(), "mer-1")
	if err != nil {
		t.Fatalf("RestoreReviewer: %v", err)
	}
	if !res.Restored {
		t.Fatalf("result = %+v, want restored reviewer", res)
	}
	if store.review.ReviewerHandleID != "review-mer-1" || store.review.AgentSessionID != "native-review-2" {
		t.Fatalf("review metadata = %+v, want restored reviewer metadata", store.review)
	}
	if store.review.ReviewerActivityState != domain.ActivityActive {
		t.Fatalf("review activity state = %q, want active hook state preserved", store.review.ReviewerActivityState)
	}
}

func TestRestoreReviewerClearsExitedActivityForRelaunchedReviewer(t *testing.T) {
	store := &fakeStore{
		review: &domain.Review{
			ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode,
			AgentSessionID: "native-1", ReviewerActivityState: domain.ActivityExited,
		},
		runs: []domain.ReviewRun{{
			ID: "run-1", ReviewID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode,
			PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha1", Status: domain.ReviewRunCompleted, Verdict: domain.VerdictApproved,
		}},
	}
	launcher := &fakeLauncher{alive: false, handle: "review-mer-1"}
	worker := liveWorker()
	worker.ReviewerHarness = domain.ReviewerClaudeCode
	eng := newEngineForTest(store, fakeSessions{rec: worker, ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	if _, err := eng.RestoreReviewer(context.Background(), "mer-1"); err != nil {
		t.Fatalf("RestoreReviewer: %v", err)
	}
	if store.review.ReviewerHandleID != "review-mer-1" || store.review.ReviewerActivityState != domain.ActivityIdle {
		t.Fatalf("review = handle %q activity %q, want relaunched reviewer idle", store.review.ReviewerHandleID, store.review.ReviewerActivityState)
	}
}

func TestRestoreReviewerKeepsExitedActivityWhenRelaunchFails(t *testing.T) {
	store := &fakeStore{
		review: &domain.Review{
			ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode,
			AgentSessionID: "native-1", ReviewerActivityState: domain.ActivityExited,
		},
		runs: []domain.ReviewRun{{ID: "run-1", ReviewID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode, Status: domain.ReviewRunCompleted}},
	}
	launcher := &fakeLauncher{alive: false, spawnErr: errors.New("resume failed")}
	worker := liveWorker()
	worker.ReviewerHarness = domain.ReviewerClaudeCode
	eng := newEngineForTest(store, fakeSessions{rec: worker, ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	if _, err := eng.RestoreReviewer(context.Background(), "mer-1"); err == nil {
		t.Fatal("RestoreReviewer succeeded, want relaunch failure")
	}
	if store.review.ReviewerActivityState != domain.ActivityExited {
		t.Fatalf("activity = %q, want exited after a failed relaunch", store.review.ReviewerActivityState)
	}
}

func TestRestoreReviewerFailsRunningRunWhenTerminalRestoreErrors(t *testing.T) {
	store := &fakeStore{
		review: &domain.Review{
			ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode,
			ReviewerHandleID: "review-mer-1", AgentSessionID: "native-1",
		},
		runs: []domain.ReviewRun{{
			ID: "run-1", ReviewID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode,
			Status: domain.ReviewRunRunning,
		}},
	}
	launcher := &fakeLauncher{alive: false, spawnErr: errors.New("resume failed")}
	worker := liveWorker()
	worker.ReviewerHarness = domain.ReviewerClaudeCode
	eng := newEngineForTest(store, fakeSessions{rec: worker, ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	if _, err := eng.RestoreReviewer(context.Background(), "mer-1"); err == nil || !strings.Contains(err.Error(), "resume failed") {
		t.Fatalf("RestoreReviewer error = %v, want resume failure", err)
	}
	if got := store.runs[0]; got.Status != domain.ReviewRunFailed || got.FailureReason != domain.ReviewFailureProcessExited {
		t.Fatalf("run after restore error = %+v", got)
	}
}

func TestRestoreReviewerClaimsNewLaunchBeforeRestoreHooksWithFencedStore(t *testing.T) {
	ctx := context.Background()
	st := newSQLiteReviewStore(t)
	worker := liveWorker()
	worker.ReviewerHarness = domain.ReviewerCodex
	seedReviewWorker(t, st, worker)
	now := time.Now().UTC().Truncate(time.Second)
	if err := st.UpsertReview(ctx, domain.Review{
		ID:                    "rev-1",
		SessionID:             worker.ID,
		ProjectID:             worker.ProjectID,
		Harness:               domain.ReviewerCodex,
		PRURL:                 "https://github.com/o/r/pull/1",
		ReviewerHandleID:      "stale-pane",
		AgentSessionID:        "native-old",
		ReviewerLaunchID:      "launch-old",
		ReviewerActivityState: domain.ActivityIdle,
		CreatedAt:             now,
		UpdatedAt:             now,
	}); err != nil {
		t.Fatalf("upsert existing review: %v", err)
	}
	if err := st.InsertReviewRun(ctx, domain.ReviewRun{
		ID:        "run-1",
		ReviewID:  "rev-1",
		SessionID: worker.ID,
		Harness:   domain.ReviewerCodex,
		PRURL:     "https://github.com/o/r/pull/1",
		TargetSHA: "sha1",
		Status:    domain.ReviewRunCompleted,
		Verdict:   domain.VerdictApproved,
		CreatedAt: now,
	}); err != nil {
		t.Fatalf("insert review run: %v", err)
	}
	launcher := &fakeLauncher{
		alive:          false,
		handle:         "review-mer-1",
		agentSessionID: "native-review-2",
		onRestore: func(spec LaunchSpec) {
			updated, err := st.UpdateReviewActivity(ctx, spec.ReviewSessionID, domain.ActivityActive, "native-review-2", spec.LaunchID)
			if err != nil {
				t.Fatalf("restore hook update: %v", err)
			}
			if !updated {
				t.Fatal("restore hook update rejected before restore completed")
			}
		},
	}
	eng := newEngineForTest(st, fakeSessions{rec: worker, ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	res, err := eng.RestoreReviewer(ctx, worker.ID)
	if err != nil {
		t.Fatalf("RestoreReviewer: %v", err)
	}
	if !res.Restored {
		t.Fatalf("result = %+v, want restored reviewer", res)
	}
	got, ok, err := st.GetReviewBySessionAndHarness(ctx, worker.ID, domain.ReviewerCodex)
	if err != nil || !ok {
		t.Fatalf("get persisted review: ok=%v err=%v", ok, err)
	}
	if got.ReviewerLaunchID == "launch-old" || got.ReviewerLaunchID == "" {
		t.Fatalf("review launch id = %q, want claimed replacement generation", got.ReviewerLaunchID)
	}
	if got.ReviewerActivityState != domain.ActivityActive || got.AgentSessionID != "native-review-2" || got.ReviewerHandleID != "review-mer-1" {
		t.Fatalf("persisted review = %+v", got)
	}
}

func TestCancelInterruptsReviewerAndCancelsRunningRuns(t *testing.T) {
	store := &fakeStore{
		review: &domain.Review{ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerCodex, ReviewerHandleID: "review-mer-1"},
		runs: []domain.ReviewRun{
			{ID: "run-1", ReviewID: "rev-1", SessionID: "mer-1", PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha1", Status: domain.ReviewRunRunning},
			{ID: "run-2", ReviewID: "rev-1", SessionID: "mer-1", PRURL: "https://github.com/o/r/pull/2", TargetSHA: "sha2", Status: domain.ReviewRunCompleted, Verdict: domain.VerdictApproved},
		},
	}
	launcher := &fakeLauncher{}
	prs := fakePRs{prs: []domain.PullRequest{
		{URL: "https://github.com/o/r/pull/1", Number: 1, HeadSHA: "sha1"},
		{URL: "https://github.com/o/r/pull/2", Number: 2, HeadSHA: "sha2"},
	}}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prs, fakeProjects{}, launcher)

	res, err := eng.Cancel(context.Background(), "mer-1")
	if err != nil {
		t.Fatalf("Cancel: %v", err)
	}
	if !launcher.cancelled || launcher.cancelledHandle != "review-mer-1" {
		t.Fatalf("launcher cancel = %v handle=%q", launcher.cancelled, launcher.cancelledHandle)
	}
	if launcher.cancelledHarness != domain.ReviewerCodex {
		t.Fatalf("cancel harness = %q, want codex", launcher.cancelledHarness)
	}
	if len(res.CancelledRuns) != 1 || res.CancelledRuns[0].ID != "run-1" {
		t.Fatalf("cancelled runs = %+v", res.CancelledRuns)
	}
	// The reviewer process is gone, so the stop is confirmed inline.
	if store.runs[0].Status != domain.ReviewRunCancelled || store.runs[0].CancelledBy != domain.ReviewCancelledByUser || store.runs[0].Body != "" {
		t.Fatalf("run not marked cancelled: %+v", store.runs[0])
	}
	if store.runs[1].Status != domain.ReviewRunCompleted {
		t.Fatalf("non-running run was changed: %+v", store.runs[1])
	}
	if store.listAllReviewRunHits != 1 {
		t.Fatalf("full review run list calls = %d, want 1 for final plan refresh only", store.listAllReviewRunHits)
	}
	if res.Reviews[0].Status == ReviewStateRunning {
		t.Fatalf("review state still running: %+v", res.Reviews[0])
	}
}

func TestCancelTargetsRunningReviewerHarness(t *testing.T) {
	store := &fakeStore{
		review: &domain.Review{ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerCodex, ReviewerHandleID: "codex-pane"},
		reviews: map[domain.ReviewerHarness]domain.Review{
			domain.ReviewerCodex:    {ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerCodex, ReviewerHandleID: "codex-pane"},
			domain.ReviewerOpenCode: {ID: "rev-open", SessionID: "mer-1", Harness: domain.ReviewerOpenCode, ReviewerHandleID: "opencode-pane"},
		},
		runs: []domain.ReviewRun{
			{ID: "run-open", ReviewID: "rev-open", SessionID: "mer-1", Harness: domain.ReviewerOpenCode, PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha1", Status: domain.ReviewRunRunning},
			{ID: "run-codex", ReviewID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerCodex, PRURL: "https://github.com/o/r/pull/2", TargetSHA: "sha2", Status: domain.ReviewRunCompleted, Verdict: domain.VerdictApproved},
		},
	}
	worker := liveWorker()
	worker.ReviewerHarness = domain.ReviewerCodex
	launcher := &fakeLauncher{}
	eng := newEngineForTest(store, fakeSessions{rec: worker, ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	res, err := eng.Cancel(context.Background(), "mer-1")
	if err != nil {
		t.Fatalf("Cancel: %v", err)
	}
	if launcher.cancelledHandle != "opencode-pane" || launcher.cancelledHarness != domain.ReviewerOpenCode {
		t.Fatalf("cancelled handle=%q harness=%q, want opencode pane", launcher.cancelledHandle, launcher.cancelledHarness)
	}
	if len(res.CancelledRuns) != 1 || res.CancelledRuns[0].ID != "run-open" {
		t.Fatalf("cancelled runs = %+v", res.CancelledRuns)
	}
	if store.runs[0].Status != domain.ReviewRunCancelled {
		t.Fatalf("opencode run not cancelled: %+v", store.runs[0])
	}
	if store.runs[1].Status != domain.ReviewRunCompleted {
		t.Fatalf("codex run was changed: %+v", store.runs[1])
	}
}

func TestCancelDoesNotInterruptIdleReviewer(t *testing.T) {
	store := &fakeStore{
		review: &domain.Review{ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerCodex, ReviewerHandleID: "review-mer-1"},
		runs: []domain.ReviewRun{{
			ID: "run-1", ReviewID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerCodex,
			PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha1", Status: domain.ReviewRunCompleted, Verdict: domain.VerdictApproved,
		}},
	}
	launcher := &fakeLauncher{}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	res, err := eng.Cancel(context.Background(), "mer-1")
	if err != nil {
		t.Fatalf("Cancel: %v", err)
	}
	if launcher.cancelled {
		t.Fatalf("idle reviewer should not be interrupted: %+v", launcher)
	}
	if len(res.CancelledRuns) != 0 {
		t.Fatalf("cancelled runs = %+v, want none", res.CancelledRuns)
	}
	if res.ReviewerHandleID != "review-mer-1" {
		t.Fatalf("reviewer handle = %q, want review-mer-1", res.ReviewerHandleID)
	}
}

func TestCancelMarksRunsCancelledWhenReviewerHandleIsGone(t *testing.T) {
	store := &fakeStore{
		review: &domain.Review{ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerCodex, ReviewerHandleID: "review-mer-1"},
		runs: []domain.ReviewRun{{
			ID: "run-1", ReviewID: "rev-1", SessionID: "mer-1",
			PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha1", Status: domain.ReviewRunRunning,
		}},
	}
	launcher := &fakeLauncher{cancelErr: errors.New("runtime: session not found")}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	res, err := eng.Cancel(context.Background(), "mer-1")
	if err != nil {
		t.Fatalf("Cancel: %v", err)
	}
	if !launcher.cancelled {
		t.Fatal("expected launcher cancellation to be attempted")
	}
	if got := store.runs[0]; got.Status != domain.ReviewRunCancelled {
		t.Fatalf("run not marked cancelled after stale handle: %+v", got)
	}
	if len(res.CancelledRuns) != 1 || res.CancelledRuns[0].ID != "run-1" {
		t.Fatalf("cancelled runs = %+v", res.CancelledRuns)
	}
}

func TestCancelKeepsRunsRunningWhenReviewerCancelFailsAndHandleIsAlive(t *testing.T) {
	store := &fakeStore{
		review: &domain.Review{ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerCodex, ReviewerHandleID: "review-mer-1"},
		runs: []domain.ReviewRun{{
			ID: "run-1", ReviewID: "rev-1", SessionID: "mer-1",
			PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha1", Status: domain.ReviewRunRunning,
		}},
	}
	launcher := &fakeLauncher{alive: true, cancelErr: errors.New("interrupt failed")}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	if _, err := eng.Cancel(context.Background(), "mer-1"); err == nil {
		t.Fatal("Cancel err = nil, want interrupt failure")
	}
	if got := store.runs[0]; got.Status != domain.ReviewRunRunning {
		t.Fatalf("run should remain running when reviewer is still alive: %+v", got)
	}
}

func TestRestoreReviewerUsesSelectedHarnessSessionAndKillsOtherActivePane(t *testing.T) {
	store := &fakeStore{
		review: &domain.Review{ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerCodex, ReviewerHandleID: "codex-pane", AgentSessionID: "codex-native"},
		reviews: map[domain.ReviewerHarness]domain.Review{
			domain.ReviewerCodex:    {ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerCodex, ReviewerHandleID: "codex-pane", AgentSessionID: "codex-native"},
			domain.ReviewerOpenCode: {ID: "rev-open", SessionID: "mer-1", ProjectID: "mer", Harness: domain.ReviewerOpenCode, AgentSessionID: "opencode-native"},
		},
		runs: []domain.ReviewRun{
			{ID: "codex-run", ReviewID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerCodex, PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha1", Status: domain.ReviewRunCompleted, Verdict: domain.VerdictApproved},
			{ID: "opencode-run", ReviewID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerOpenCode, PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha1", Status: domain.ReviewRunCompleted, Verdict: domain.VerdictApproved},
		},
	}
	worker := liveWorker()
	worker.ReviewerHarness = domain.ReviewerOpenCode
	launcher := &fakeLauncher{alive: true, handle: "opencode-pane", agentSessionID: "opencode-native"}
	eng := newEngineForTest(store, fakeSessions{rec: worker, ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	res, err := eng.RestoreReviewer(context.Background(), "mer-1")
	if err != nil {
		t.Fatalf("RestoreReviewer: %v", err)
	}
	if !res.Restored || res.ReviewerHandleID != "opencode-pane" || !launcher.restored {
		t.Fatalf("expected opencode reviewer restore: res=%+v launcher=%+v", res, launcher)
	}
	if !launcher.destroyed || launcher.destroyedHandle != "codex-pane" {
		t.Fatalf("expected active codex pane to be destroyed: %+v", launcher)
	}
	if launcher.gotSpec.Harness != domain.ReviewerOpenCode || launcher.gotSpec.AgentSessionID != "opencode-native" {
		t.Fatalf("restore spec = %+v", launcher.gotSpec)
	}
	if len(launcher.gotSpec.PreviousRuns) != 1 || launcher.gotSpec.PreviousRuns[0].ID != "opencode-run" {
		t.Fatalf("previous runs = %+v, want only opencode history", launcher.gotSpec.PreviousRuns)
	}
	if store.review.Harness != domain.ReviewerOpenCode || store.review.ReviewerHandleID != "opencode-pane" || store.review.AgentSessionID != "opencode-native" {
		t.Fatalf("active review row = %+v, want restored opencode", store.review)
	}
}

func TestSwitchReviewerRestartsLivePaneWhenOnlyConfigChanges(t *testing.T) {
	store := &fakeStore{
		review: &domain.Review{ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerCodex, ReviewerHandleID: "codex-pane", AgentSessionID: "codex-native"},
		reviews: map[domain.ReviewerHarness]domain.Review{
			domain.ReviewerCodex: {ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerCodex, ReviewerHandleID: "codex-pane", AgentSessionID: "codex-native"},
		},
		runs: []domain.ReviewRun{{ID: "codex-run", ReviewID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerCodex, PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha1", Status: domain.ReviewRunCompleted, Verdict: domain.VerdictApproved}},
	}
	worker := liveWorker()
	worker.ReviewerHarness = domain.ReviewerCodex
	worker.ReviewerConfig = domain.AgentConfig{Model: "gpt-old"}
	launcher := &fakeLauncher{alive: true, handle: "codex-pane-2"}
	eng := newEngineForTest(store, fakeSessions{rec: worker, ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	res, err := eng.SwitchReviewer(context.Background(), "mer-1", domain.ReviewerCodex, domain.AgentConfig{Model: "gpt-new"})
	if err != nil {
		t.Fatalf("SwitchReviewer: %v", err)
	}
	if !launcher.destroyed || launcher.destroyedHandle != "codex-pane" {
		t.Fatalf("expected active pane destroyed: %+v", launcher)
	}
	if !launcher.restored || launcher.gotSpec.AgentConfig.Model != "gpt-new" || launcher.gotSpec.AgentSessionID != "" {
		t.Fatalf("restore spec = %+v, want restarted with new config and no native session", launcher.gotSpec)
	}
	if len(store.agentSessionUpdates) != 1 || store.agentSessionUpdates[0].agentSessionID != "" {
		t.Fatalf("agent session updates = %+v, want cleared native session", store.agentSessionUpdates)
	}
	if res.ReviewerHandleID != "codex-pane-2" || res.ReviewerHarness != domain.ReviewerCodex {
		t.Fatalf("result = %+v", res)
	}
}

func TestSwitchReviewerKeepsDefaultReviewerInheritanceWhenSavingConfig(t *testing.T) {
	store := &fakeStore{}
	worker := liveWorker()
	launcher := &fakeLauncher{handle: "review-mer-2"}
	projects := fakeProjects{cfg: domain.ProjectConfig{Reviewers: []domain.ReviewerConfig{{
		Harness: domain.ReviewerClaudeCode,
	}}}}
	eng := newEngineForTest(store, fakeSessions{rec: worker, ok: true}, prAt("sha1"), projects, launcher)

	res, err := eng.SwitchReviewer(context.Background(), "mer-1", "", domain.AgentConfig{Model: "claude-3.7"})
	if err != nil {
		t.Fatalf("SwitchReviewer: %v", err)
	}
	if len(store.reviewerConfigUpdates) != 1 {
		t.Fatalf("reviewer config updates = %+v, want one", store.reviewerConfigUpdates)
	}
	if got := store.reviewerConfigUpdates[0]; got.harness != "" || got.config.Model != "claude-3.7" {
		t.Fatalf("persisted reviewer config = %+v, want default reviewer + model", got)
	}
	if res.ReviewerHarness != domain.ReviewerClaudeCode {
		t.Fatalf("result reviewer harness = %q, want claude-code", res.ReviewerHarness)
	}
	worker.ReviewerHarness = store.reviewerConfigUpdates[0].harness
	worker.ReviewerConfig = store.reviewerConfigUpdates[0].config
	eng.projects = fakeProjects{cfg: domain.ProjectConfig{Reviewers: []domain.ReviewerConfig{{
		Harness: domain.ReviewerOpenCode,
	}}}}
	selected, selectedConfig, err := eng.reviewerSelection(context.Background(), worker)
	if err != nil {
		t.Fatalf("reviewerSelection after project change: %v", err)
	}
	if selected != domain.ReviewerOpenCode || selectedConfig.Model != "claude-3.7" {
		t.Fatalf("selection after project reviewer change = (%q, %+v), want inherited opencode config", selected, selectedConfig)
	}
}

func TestSwitchReviewerCompletedIdleReviewerEmitsCDC(t *testing.T) {
	ctx := context.Background()
	st := newSQLiteReviewStore(t)
	now := time.Now().UTC().Truncate(time.Second)
	worker := liveWorker()
	worker.AutoReviewEnabled = true
	worker.ReviewerHarness = domain.ReviewerCodex
	worker.CreatedAt = now
	worker.UpdatedAt = now
	seedReviewWorker(t, st, worker)

	if err := st.UpsertReview(ctx, domain.Review{
		ID:                    "rev-codex",
		SessionID:             worker.ID,
		ProjectID:             worker.ProjectID,
		Harness:               domain.ReviewerCodex,
		PRURL:                 "https://github.com/o/r/pull/1",
		ReviewerHandleID:      "codex-pane",
		ReviewerActivityState: domain.ActivityIdle,
		InterfaceMode:         domain.ReviewerInterfaceTUI,
		CreatedAt:             now,
		UpdatedAt:             now,
	}); err != nil {
		t.Fatalf("UpsertReview: %v", err)
	}
	if err := st.InsertReviewRun(ctx, domain.ReviewRun{
		ID:        "run-completed",
		ReviewID:  "rev-codex",
		SessionID: worker.ID,
		Harness:   domain.ReviewerCodex,
		PRURL:     "https://github.com/o/r/pull/1",
		TargetSHA: "sha1",
		Status:    domain.ReviewRunCompleted,
		Verdict:   domain.VerdictApproved,
		CreatedAt: now,
	}); err != nil {
		t.Fatalf("InsertReviewRun: %v", err)
	}

	beforeSeq, err := st.LatestSeq(ctx)
	if err != nil {
		t.Fatalf("LatestSeq: %v", err)
	}

	launcher := &fakeLauncher{alive: true}
	eng := New(Deps{
		Store:    st,
		Sessions: st,
		PRs:      prAt("sha1"),
		Projects: st,
		Launcher: launcher,
		Clock:    func() time.Time { return now.Add(time.Minute) },
	})

	res, err := eng.SwitchReviewer(ctx, worker.ID, domain.ReviewerClaudeCode, domain.AgentConfig{})
	if err != nil {
		t.Fatalf("SwitchReviewer: %v", err)
	}
	if !launcher.destroyed || launcher.destroyedHandle != "codex-pane" {
		t.Fatalf("expected old reviewer pane destroyed, got %+v", launcher)
	}
	if res.ReviewerHandleID != "" || len(res.ActiveReviewers) != 0 {
		t.Fatalf("post-switch reviews = %+v, want cleared handle and no active reviewers", res)
	}

	events, err := st.EventsAfter(ctx, beforeSeq, 100)
	if err != nil {
		t.Fatalf("EventsAfter: %v", err)
	}
	var sawConfigChanged, sawHandleCleared bool
	for _, ev := range events {
		if ev.SessionID != string(worker.ID) || ev.Type != cdc.EventSessionUpdated {
			continue
		}
		var payload map[string]any
		if err := json.Unmarshal(ev.Payload, &payload); err != nil {
			t.Fatalf("unmarshal CDC payload: %v", err)
		}
		if payload["reviewerConfigChanged"] == true && payload["reviewerHarness"] == string(domain.ReviewerClaudeCode) {
			sawConfigChanged = true
		}
		if payload["reviewSurface"] == true && payload["reviewId"] == "rev-codex" && payload["reviewerHandleId"] == "" {
			sawHandleCleared = true
		}
	}
	if !sawConfigChanged || !sawHandleCleared {
		t.Fatalf("SwitchReviewer CDC events = %+v; want reviewerConfigChanged (%v) and cleared reviewSurface (%v)", events, sawConfigChanged, sawHandleCleared)
	}
}

func TestTerminateReviewerDestroysPaneAndCancelsRunningRuns(t *testing.T) {
	store := &fakeStore{
		review: &domain.Review{ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerCodex, ReviewerHandleID: "review-mer-1"},
		runs: []domain.ReviewRun{{
			ID: "run-1", ReviewID: "rev-1", SessionID: "mer-1",
			Status: domain.ReviewRunRunning, Verdict: domain.VerdictNone,
		}},
	}
	launcher := &fakeLauncher{}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	res, err := eng.TerminateReviewer(context.Background(), "mer-1", "cancelled by worker termination")
	if err != nil {
		t.Fatalf("TerminateReviewer: %v", err)
	}
	if !launcher.destroyed || launcher.destroyedHandle != "review-mer-1" {
		t.Fatalf("launcher destroy = %v handle=%q", launcher.destroyed, launcher.destroyedHandle)
	}
	if launcher.cancelled {
		t.Fatal("TerminateReviewer must hard-destroy, not adapter-cancel")
	}
	if res.ReviewerHandleID != "review-mer-1" || len(res.CancelledRuns) != 1 {
		t.Fatalf("terminate result = %+v", res)
	}
	if store.runs[0].Status != domain.ReviewRunCancelled || store.runs[0].CancelledBy != domain.ReviewCancelledByWorkerLifecycle || store.runs[0].Body != "" {
		t.Fatalf("run after terminate = %+v", store.runs[0])
	}
	if store.review.ReviewerHandleID != "" {
		t.Fatalf("reviewer handle after terminate = %q, want cleared", store.review.ReviewerHandleID)
	}
	list, err := eng.List(context.Background(), "mer-1")
	if err != nil {
		t.Fatalf("List after terminate: %v", err)
	}
	if list.ReviewerHandleID != "" {
		t.Fatalf("list reviewer handle after terminate = %q, want empty", list.ReviewerHandleID)
	}
}

func TestTerminateReviewerWaitsForInFlightTriggerSpawn(t *testing.T) {
	spawnStarted := make(chan struct{})
	unblockSpawn := make(chan struct{})
	destroyCalled := make(chan string, 1)
	store := &fakeStore{}
	launcher := &fakeLauncher{
		handle:        "review-mer-1",
		spawnStarted:  spawnStarted,
		unblockSpawn:  unblockSpawn,
		destroyCalled: destroyCalled,
	}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	triggerDone := make(chan error, 1)
	go func() {
		_, err := trigger(context.Background(), eng, "mer-1", domain.ReviewerCodex, domain.AgentConfig{})
		triggerDone <- err
	}()
	<-spawnStarted

	terminateDone := make(chan error, 1)
	go func() {
		_, err := eng.TerminateReviewer(context.Background(), "mer-1", "cancelled by worker termination")
		terminateDone <- err
	}()

	select {
	case handleID := <-destroyCalled:
		t.Fatalf("TerminateReviewer destroyed %q before trigger spawn completed", handleID)
	case <-time.After(25 * time.Millisecond):
	}
	close(unblockSpawn)
	if err := <-triggerDone; err != nil {
		t.Fatalf("Trigger: %v", err)
	}
	if err := <-terminateDone; err != nil {
		t.Fatalf("TerminateReviewer: %v", err)
	}
	if handleID := <-destroyCalled; handleID != "review-mer-1" {
		t.Fatalf("destroyed handle = %q, want review-mer-1", handleID)
	}
	if store.review == nil || store.review.ReviewerHandleID != "" {
		t.Fatalf("review row after terminate = %+v, want cleared handle", store.review)
	}
	if len(store.runs) != 1 || store.runs[0].Status != domain.ReviewRunCancelled {
		t.Fatalf("runs after terminate = %+v, want cancelled trigger run", store.runs)
	}
}

func TestTerminateReviewerCancelsRunningRunsWithoutReviewerHandle(t *testing.T) {
	store := &fakeStore{
		review: &domain.Review{ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerCodex},
		runs: []domain.ReviewRun{{
			ID: "run-1", ReviewID: "rev-1", SessionID: "mer-1",
			Status: domain.ReviewRunRunning, Verdict: domain.VerdictNone,
		}},
	}
	launcher := &fakeLauncher{}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	res, err := eng.TerminateReviewer(context.Background(), "mer-1", "")
	if err != nil {
		t.Fatalf("TerminateReviewer: %v", err)
	}
	if launcher.destroyed {
		t.Fatal("destroy should not run without a reviewer handle")
	}
	if len(res.CancelledRuns) != 1 {
		t.Fatalf("cancelled runs = %d, want 1", len(res.CancelledRuns))
	}
	if store.runs[0].Status != domain.ReviewRunCancelled || store.runs[0].CancelledBy != domain.ReviewCancelledByWorkerLifecycle {
		t.Fatalf("run after terminate = %+v", store.runs[0])
	}
}

func TestTerminateReviewerNoopsWhenNoReviewHistory(t *testing.T) {
	store := &fakeStore{}
	launcher := &fakeLauncher{}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	if _, err := eng.TerminateReviewer(context.Background(), "mer-1", ""); err != nil {
		t.Fatalf("TerminateReviewer: %v", err)
	}
	if launcher.destroyed {
		t.Fatal("destroy should not run without a reviewer handle")
	}
}

func TestTriggerConcurrentSameWorkerSpawnsOnce(t *testing.T) {
	store := &fakeStore{}
	launcher := &fakeLauncher{handle: "review-mer-1"}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	const n = 8
	var wg sync.WaitGroup
	results := make([]TriggerResult, n)
	errs := make([]error, n)
	wg.Add(n)
	for i := 0; i < n; i++ {
		go func(i int) {
			defer wg.Done()
			results[i], errs[i] = trigger(context.Background(), eng, "mer-1", "", domain.AgentConfig{})
		}(i)
	}
	wg.Wait()

	created := 0
	for i := 0; i < n; i++ {
		if errs[i] != nil {
			t.Fatalf("Trigger[%d]: %v", i, errs[i])
		}
		if results[i].Created {
			created++
		}
	}
	if created != 1 {
		t.Errorf("Created=true count = %d, want exactly 1", created)
	}
	if launcher.spawnCount != 1 {
		t.Errorf("reviewer spawn count = %d, want 1", launcher.spawnCount)
	}
	if len(store.runs) != 1 {
		t.Errorf("recorded review runs = %d, want 1", len(store.runs))
	} else if !store.runs[0].AutoInjectReview {
		t.Error("review run did not snapshot the enabled session injection policy")
	}
}

func TestTriggerSnapshotsDisabledInjectionPolicy(t *testing.T) {
	store := &fakeStore{}
	worker := liveWorker()
	worker.AutoInjectReview = false
	eng := newEngineForTest(store, fakeSessions{rec: worker, ok: true}, prAt("sha1"), fakeProjects{}, &fakeLauncher{handle: "review-mer-1"})

	result, err := trigger(context.Background(), eng, worker.ID, "", domain.AgentConfig{})
	if err != nil {
		t.Fatal(err)
	}
	if result.Run.AutoInjectReview || len(store.runs) != 1 || store.runs[0].AutoInjectReview {
		t.Fatalf("review run injection snapshot = result:%v stored:%+v, want disabled", result.Run.AutoInjectReview, store.runs)
	}
}

func TestTriggerFallsBackToExistingRunOnUniqueConflict(t *testing.T) {
	// The idempotency check passes (no run yet), but the insert loses to a
	// concurrent writer the unique index already accepted.
	store := &fakeStore{insertErr: domain.ErrDuplicateReviewRun}
	launcher := &fakeLauncher{handle: "review-mer-1"}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	res, err := trigger(context.Background(), eng, "mer-1", "", domain.AgentConfig{})
	if err != nil {
		t.Fatalf("Trigger: %v", err)
	}
	if res.Created {
		t.Fatalf("expected Created=false on unique conflict: %+v", res)
	}
	if res.Run.TargetSHA != "sha1" || !strings.HasPrefix(res.Run.ID, "winner-") {
		t.Fatalf("expected the recorded winner run, got %+v", res.Run)
	}
	if launcher.spawnCount != 0 {
		t.Fatalf("reviewer should not launch after unique conflict: %+v", launcher)
	}
}

func TestTriggerDuplicateFallbackUsesRequestedHarness(t *testing.T) {
	store := &fakeStore{
		insertErr:              domain.ErrDuplicateReviewRun,
		insertErrWinnerAtFront: true,
		runs: []domain.ReviewRun{{
			ID: "other-harness-run", SessionID: "mer-1", PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha1",
			Harness: domain.ReviewerClaudeCode,
			Status:  domain.ReviewRunCompleted, Verdict: domain.VerdictApproved,
		}},
	}
	launcher := &fakeLauncher{handle: "review-mer-1"}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	res, err := trigger(context.Background(), eng, "mer-1", domain.ReviewerCodex, domain.AgentConfig{})
	if err != nil {
		t.Fatalf("Trigger: %v", err)
	}
	if res.Created {
		t.Fatalf("expected Created=false on unique conflict: %+v", res)
	}
	if res.Run.Harness != domain.ReviewerCodex || !strings.HasPrefix(res.Run.ID, "winner-") {
		t.Fatalf("expected duplicate fallback to return the codex winner, got %+v", res.Run)
	}
	if launcher.spawnCount != 0 {
		t.Fatalf("reviewer should not launch after unique conflict: %+v", launcher)
	}
}

func TestTriggerIsIdempotentForSameCommit(t *testing.T) {
	store := &fakeStore{
		review: &domain.Review{ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode, ReviewerHandleID: "review-mer-1", AgentSessionID: "native-reviewer-1"},
		runs: []domain.ReviewRun{{
			ID: "run-1", SessionID: "mer-1", PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha1",
			Status: domain.ReviewRunCompleted, Verdict: domain.VerdictApproved,
		}},
	}
	launcher := &fakeLauncher{alive: true, handle: "review-mer-1"}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	res, err := trigger(context.Background(), eng, "mer-1", "", domain.AgentConfig{})
	if err != nil {
		t.Fatalf("Trigger: %v", err)
	}
	if res.Created || res.Run.ID != "run-1" || res.ReviewerHandleID != "review-mer-1" {
		t.Fatalf("expected reuse of existing run: %+v", res)
	}
	if launcher.spawned || launcher.notified {
		t.Fatalf("should not launch for an already-reviewed commit: %+v", launcher)
	}
	if len(store.runs) != 1 {
		t.Fatalf("should not insert another run: %+v", store.runs)
	}
}

// Choosing a different reviewer is a request for a second opinion on this exact
// commit. Before this, an approved commit was skipped before the harness was
// even consulted, so the picker looked broken precisely when a user would reach
// for it: pick another agent, nothing happens.
func TestTriggerRunsAnotherHarnessOnAnAlreadyApprovedCommit(t *testing.T) {
	store := &fakeStore{
		review: &domain.Review{ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode, ReviewerHandleID: "review-mer-1"},
		runs: []domain.ReviewRun{{
			ID: "run-1", SessionID: "mer-1", PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha1",
			Harness: domain.ReviewerClaudeCode,
			Status:  domain.ReviewRunCompleted, Verdict: domain.VerdictApproved,
		}},
	}
	launcher := &fakeLauncher{alive: true}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	res, err := trigger(context.Background(), eng, "mer-1", domain.ReviewerCodex, domain.AgentConfig{})
	if err != nil {
		t.Fatalf("Trigger: %v", err)
	}
	if !res.Created {
		t.Fatalf("a different harness should start a new pass: %+v", res)
	}
	if len(store.runs) != 2 {
		t.Fatalf("expected a second run for the other harness, got %d: %+v", len(store.runs), store.runs)
	}
	if res.Run.Harness != domain.ReviewerCodex {
		t.Fatalf("new run should record the requested harness, got %q", res.Run.Harness)
	}
}

func TestTriggerHarnessOverrideDoesNotRestartRunningReviewJustBecauseResolvedConfigIsNonEmpty(t *testing.T) {
	store := &fakeStore{
		review: &domain.Review{ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerCodex, ReviewerHandleID: "codex-pane"},
		runs: []domain.ReviewRun{{
			ID: "run-1", SessionID: "mer-1", PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha1",
			Harness: domain.ReviewerClaudeCode,
			Status:  domain.ReviewRunRunning, Verdict: domain.VerdictNone,
		}},
	}
	worker := liveWorker()
	worker.ReviewerHarness = domain.ReviewerClaudeCode
	worker.ReviewerConfig = domain.AgentConfig{Model: "gpt-5"}
	launcher := &fakeLauncher{alive: true, handle: "codex-pane"}
	eng := newEngineForTest(store, fakeSessions{rec: worker, ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	res, err := trigger(context.Background(), eng, "mer-1", domain.ReviewerCodex, domain.AgentConfig{})
	if err != nil {
		t.Fatalf("Trigger: %v", err)
	}
	if !res.Created {
		t.Fatalf("different harness should still create a second-opinion run: %+v", res)
	}
	if len(store.runs) != 2 {
		t.Fatalf("runs = %+v, want original running pass plus new second-opinion run", store.runs)
	}
	if got := store.runs[0]; got.Status != domain.ReviewRunRunning || got.Harness != domain.ReviewerClaudeCode {
		t.Fatalf("original run = %+v, want unchanged running claude-code pass", got)
	}
	if got := store.runs[1]; got.Harness != domain.ReviewerCodex || got.Status != domain.ReviewRunRunning {
		t.Fatalf("new run = %+v, want running codex second-opinion pass", got)
	}
	if launcher.notified {
		t.Fatalf("different harness should spawn a second-opinion reviewer, not notify existing pane: %+v", launcher)
	}
	if !launcher.spawned {
		t.Fatalf("expected a new reviewer process for the different harness: %+v", launcher)
	}
}

// The project default must not re-review an approved commit on every trigger.
// Only an explicit pick counts as asking for a second opinion.
func TestTriggerWithoutOverrideStillSkipsAnApprovedCommit(t *testing.T) {
	store := &fakeStore{
		review: &domain.Review{ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode, ReviewerHandleID: "review-mer-1"},
		runs: []domain.ReviewRun{{
			ID: "run-1", SessionID: "mer-1", PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha1",
			Harness: domain.ReviewerClaudeCode,
			Status:  domain.ReviewRunCompleted, Verdict: domain.VerdictApproved,
		}},
	}
	launcher := &fakeLauncher{alive: true}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	res, err := trigger(context.Background(), eng, "mer-1", "", domain.AgentConfig{})
	if err != nil {
		t.Fatalf("Trigger: %v", err)
	}
	if res.Created || len(store.runs) != 1 {
		t.Fatalf("no override should still reuse the existing pass: created=%v runs=%+v", res.Created, store.runs)
	}
}

func TestTriggerWithPersistedReviewerConfigStillReusesSameCommit(t *testing.T) {
	store := &fakeStore{
		review: &domain.Review{ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode, ReviewerHandleID: "review-mer-1", AgentSessionID: "native-reviewer-1"},
		runs: []domain.ReviewRun{{
			ID: "run-1", SessionID: "mer-1", PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha1",
			Harness: domain.ReviewerClaudeCode,
			Status:  domain.ReviewRunCompleted, Verdict: domain.VerdictApproved,
		}},
	}
	worker := liveWorker()
	worker.ReviewerHarness = domain.ReviewerClaudeCode
	worker.ReviewerConfig = domain.AgentConfig{Model: "gpt-5"}
	launcher := &fakeLauncher{alive: true, handle: "review-mer-1"}
	eng := newEngineForTest(store, fakeSessions{rec: worker, ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	res, err := trigger(context.Background(), eng, "mer-1", "", domain.AgentConfig{Model: "gpt-5"})
	if err != nil {
		t.Fatalf("Trigger: %v", err)
	}
	if res.Created || res.Run.ID != "run-1" || len(store.runs) != 1 {
		t.Fatalf("same persisted config should reuse existing pass: %+v runs=%+v", res, store.runs)
	}
	if launcher.spawned || launcher.notified {
		t.Fatalf("should not relaunch for unchanged persisted reviewer config: %+v", launcher)
	}
}

func TestTriggerWithPersistedReviewerConfigAndSameHarnessOverrideStillReusesSameCommit(t *testing.T) {
	store := &fakeStore{
		review: &domain.Review{ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode, ReviewerHandleID: "review-mer-1", AgentSessionID: "native-reviewer-1"},
		runs: []domain.ReviewRun{{
			ID: "run-1", SessionID: "mer-1", PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha1",
			Harness: domain.ReviewerClaudeCode,
			Status:  domain.ReviewRunCompleted, Verdict: domain.VerdictApproved,
		}},
	}
	worker := liveWorker()
	worker.ReviewerHarness = domain.ReviewerClaudeCode
	worker.ReviewerConfig = domain.AgentConfig{Model: "gpt-5"}
	launcher := &fakeLauncher{alive: true, handle: "review-mer-1"}
	eng := newEngineForTest(store, fakeSessions{rec: worker, ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	res, err := trigger(context.Background(), eng, "mer-1", domain.ReviewerClaudeCode, domain.AgentConfig{Model: "gpt-5"})
	if err != nil {
		t.Fatalf("Trigger: %v", err)
	}
	if res.Created || res.Run.ID != "run-1" || len(store.runs) != 1 {
		t.Fatalf("same persisted config with same harness override should reuse existing pass: %+v runs=%+v", res, store.runs)
	}
	if launcher.spawned || launcher.notified {
		t.Fatalf("should not relaunch for unchanged persisted reviewer config with same harness override: %+v", launcher)
	}
}

// Re-picking the harness that already reviewed this commit is not a second
// opinion, so it must still reuse rather than run the same agent twice.
func TestTriggerWithSameHarnessOverrideStillReuses(t *testing.T) {
	store := &fakeStore{
		review: &domain.Review{ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode, ReviewerHandleID: "review-mer-1"},
		runs: []domain.ReviewRun{{
			ID: "run-1", SessionID: "mer-1", PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha1",
			Harness: domain.ReviewerClaudeCode,
			Status:  domain.ReviewRunCompleted, Verdict: domain.VerdictApproved,
		}},
	}
	launcher := &fakeLauncher{alive: true}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	res, err := trigger(context.Background(), eng, "mer-1", domain.ReviewerClaudeCode, domain.AgentConfig{})
	if err != nil {
		t.Fatalf("Trigger: %v", err)
	}
	if res.Created || len(store.runs) != 1 {
		t.Fatalf("same harness should reuse: created=%v runs=%+v", res.Created, store.runs)
	}
}

func TestTriggerConfigOnlyOverrideUsesResolvedHarnessAndConfig(t *testing.T) {
	store := &fakeStore{
		runs: []domain.ReviewRun{{
			ID: "run-1", SessionID: "mer-1", PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha1",
			Harness: domain.ReviewerClaudeCode,
			Status:  domain.ReviewRunCompleted, Verdict: domain.VerdictApproved,
		}},
	}
	launcher := &fakeLauncher{handle: "review-mer-2"}
	projects := fakeProjects{cfg: domain.ProjectConfig{Reviewers: []domain.ReviewerConfig{{
		Harness:     domain.ReviewerClaudeCode,
		AgentConfig: domain.AgentConfig{Model: "claude-old"},
	}}}}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), projects, launcher)

	res, err := trigger(context.Background(), eng, "mer-1", "", domain.AgentConfig{Model: "claude-new"})
	if err != nil {
		t.Fatalf("Trigger: %v", err)
	}
	if !res.Created {
		t.Fatalf("config-only override should force a new pass: %+v", res)
	}
	if res.Run.Harness != domain.ReviewerClaudeCode {
		t.Fatalf("run harness = %q, want resolved claude-code", res.Run.Harness)
	}
	if got := launcher.gotSpec.AgentConfig; got.Model != "claude-new" {
		t.Fatalf("spawn config = %+v, want model override preserved", got)
	}
}

func TestTriggerConfigOnlyOverrideMergesResolvedConfig(t *testing.T) {
	store := &fakeStore{
		runs: []domain.ReviewRun{{
			ID: "run-1", SessionID: "mer-1", PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha1",
			Harness: domain.ReviewerClaudeCode,
			Status:  domain.ReviewRunCompleted, Verdict: domain.VerdictApproved,
		}},
	}
	launcher := &fakeLauncher{handle: "review-mer-2"}
	projects := fakeProjects{cfg: domain.ProjectConfig{Reviewers: []domain.ReviewerConfig{{
		Harness:     domain.ReviewerClaudeCode,
		AgentConfig: domain.AgentConfig{Model: "claude-old", Permissions: domain.PermissionModeBypassPermissions},
	}}}}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), projects, launcher)

	if _, err := trigger(context.Background(), eng, "mer-1", "", domain.AgentConfig{Model: "claude-new"}); err != nil {
		t.Fatalf("Trigger: %v", err)
	}
	if got := launcher.gotSpec.AgentConfig; got.Model != "claude-new" || got.Permissions != domain.PermissionModeBypassPermissions {
		t.Fatalf("spawn config = %+v, want merged override plus inherited permissions", got)
	}
}

func TestTriggerSameHarnessOverrideMergesResolvedConfig(t *testing.T) {
	store := &fakeStore{
		runs: []domain.ReviewRun{{
			ID: "run-1", SessionID: "mer-1", PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha1",
			Harness: domain.ReviewerClaudeCode,
			Status:  domain.ReviewRunCompleted, Verdict: domain.VerdictApproved,
		}},
	}
	launcher := &fakeLauncher{handle: "review-mer-2"}
	projects := fakeProjects{cfg: domain.ProjectConfig{Reviewers: []domain.ReviewerConfig{{
		Harness:     domain.ReviewerClaudeCode,
		AgentConfig: domain.AgentConfig{Model: "claude-old", Permissions: domain.PermissionModeBypassPermissions},
	}}}}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), projects, launcher)

	if _, err := trigger(context.Background(), eng, "mer-1", domain.ReviewerClaudeCode, domain.AgentConfig{Model: "claude-new"}); err != nil {
		t.Fatalf("Trigger: %v", err)
	}
	if got := launcher.gotSpec.AgentConfig; got.Model != "claude-new" || got.Permissions != domain.PermissionModeBypassPermissions {
		t.Fatalf("spawn config = %+v, want explicit same-harness override merged with inherited permissions", got)
	}
}

func TestReviewerSelectionMergesSessionConfigWithProjectReviewerConfig(t *testing.T) {
	worker := liveWorker()
	worker.ReviewerConfig = domain.AgentConfig{Model: "gpt-5", Effort: "high"}
	eng := newEngineForTest(&fakeStore{}, fakeSessions{rec: worker, ok: true}, prAt("sha1"), fakeProjects{cfg: domain.ProjectConfig{Reviewers: []domain.ReviewerConfig{{
		Harness:     domain.ReviewerClaudeCode,
		AgentConfig: domain.AgentConfig{Permissions: domain.PermissionModeBypassPermissions},
	}}}}, &fakeLauncher{})

	harness, config, err := eng.reviewerSelection(context.Background(), worker)
	if err != nil {
		t.Fatalf("reviewerSelection: %v", err)
	}
	if harness != domain.ReviewerClaudeCode {
		t.Fatalf("harness = %q, want claude-code", harness)
	}
	if config.Model != "gpt-5" || config.Effort != "high" || config.Permissions != domain.PermissionModeBypassPermissions {
		t.Fatalf("config = %+v, want merged session override + project permissions", config)
	}
}

func TestTriggerRunsTheCatalogDefaultForAnUnconfiguredOpenCodeReviewer(t *testing.T) {
	const catalogModel = "opencode-go/deepseek-v4.1-flash"
	emptyReviewer := domain.ReviewerConfig{Harness: domain.ReviewerOpenCodeV2}
	pinnedReviewer := domain.ReviewerConfig{
		Harness: domain.ReviewerOpenCodeV2, AgentConfig: domain.AgentConfig{Model: "project/model"},
	}
	cases := []struct {
		name    string
		project domain.ReviewerConfig
		saved   domain.AgentConfig
		request domain.AgentConfig
		legacy  bool
		want    string
	}{
		{name: "empty project", project: emptyReviewer, want: catalogModel},
		{name: "replace pane with unknown model", project: emptyReviewer, legacy: true, want: catalogModel},
		{name: "project pin", project: pinnedReviewer, want: "project/model"},
		{name: "session pin", project: pinnedReviewer, saved: domain.AgentConfig{Model: "session/model"}, want: "session/model"},
		{name: "request pin", project: pinnedReviewer, request: domain.AgentConfig{Model: "request/model"}, want: "request/model"},
		{name: "provider default", project: pinnedReviewer, request: domain.AgentConfig{DefaultModel: true}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			worker := liveWorker()
			worker.ReviewerConfig = tc.saved
			store := &fakeStore{}
			launcher := &fakeLauncher{}
			if tc.legacy {
				store.review = &domain.Review{ID: "rev-1", SessionID: worker.ID, Harness: domain.ReviewerOpenCodeV2,
					ReviewerHandleID: "review-mer-1", AgentSessionID: "legacy-session", ReviewerLaunchID: "legacy-launch"}
				launcher.alive = true
			}
			project := fakeProjects{cfg: domain.ProjectConfig{Reviewers: []domain.ReviewerConfig{tc.project}}}
			eng := newEngineForTest(store, fakeSessions{rec: worker, ok: true}, prAt("sha1"), project, launcher)
			eng.openCodeDefaultModel = func(context.Context, domain.ProjectID) string { return catalogModel }
			source := domain.ReviewTriggerAuto
			if !tc.request.IsZero() {
				source = domain.ReviewTriggerManual
			}
			result, err := eng.TriggerWithOptions(t.Context(), worker.ID, TriggerOptions{Harness: tc.project.Harness, Config: tc.request, Source: source})
			if err != nil {
				t.Fatal(err)
			}
			if !result.Created || launcher.gotSpec.AgentConfig.Model != tc.want {
				t.Fatalf("review created = %v, launch model = %q, want a new review with %q", result.Created, launcher.gotSpec.AgentConfig.Model, tc.want)
			}
			if tc.legacy && (!launcher.spawned || launcher.notified || launcher.gotSpec.AgentSessionID != "") {
				t.Fatal("review must start a fresh OpenCode session when the old pane's model is unknown")
			}
		})
	}
}

func TestFailedOpenCode2UnknownModelReplacementChecksPreviousPane(t *testing.T) {
	for _, tc := range []struct {
		name  string
		alive bool
		want  domain.ActivityState
	}{
		{name: "old pane stopped", want: domain.ActivityExited},
		{name: "old pane survived", alive: true, want: domain.ActivityActive},
	} {
		t.Run(tc.name, func(t *testing.T) {
			worker := liveWorker()
			const harness = domain.ReviewerOpenCodeV2
			store := &fakeStore{review: &domain.Review{
				ID: "rev-1", SessionID: worker.ID, Harness: harness, ReviewerHandleID: "review-mer-1",
				AgentSessionID: "old-native-session", ReviewerLaunchID: "old-launch", ReviewerActivityState: domain.ActivityActive,
			}}
			launchErr := errors.New("replacement launch failed")
			launcher := &fakeLauncher{alive: true, spawnErr: launchErr}
			launcher.onSpawn = func(LaunchSpec) {
				launcher.spawned = false
				launcher.alive = tc.alive
			}
			project := fakeProjects{cfg: domain.ProjectConfig{Reviewers: []domain.ReviewerConfig{{Harness: harness}}}}
			engine := newEngineForTest(store, fakeSessions{rec: worker, ok: true}, prAt("sha1"), project, launcher)
			engine.openCodeDefaultModel = func(context.Context, domain.ProjectID) string { return "opencode-go/default-model" }
			_, err := engine.TriggerWithOptions(t.Context(), worker.ID, TriggerOptions{Harness: harness, Source: domain.ReviewTriggerAuto})
			if !errors.Is(err, launchErr) || launcher.spawnCount != 1 || launcher.notified {
				t.Fatalf("expected failed replacement, got err = %v, launches = %d, notified = %v", err, launcher.spawnCount, launcher.notified)
			}
			if store.review.ReviewerActivityState != tc.want || store.review.ReviewerLaunchID != "old-launch" {
				t.Fatalf("review activity = %q, launch = %q, want %q, old-launch", store.review.ReviewerActivityState, store.review.ReviewerLaunchID, tc.want)
			}
		})
	}
}

func TestTriggerConfigOverrideRestartsAliveReviewerPane(t *testing.T) {
	store := &fakeStore{
		review: &domain.Review{ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode, ReviewerHandleID: "review-mer-1", AgentSessionID: "native-reviewer-1"},
		runs: []domain.ReviewRun{{
			ID: "run-1", SessionID: "mer-1", PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha1",
			Harness: domain.ReviewerClaudeCode,
			Status:  domain.ReviewRunCompleted, Verdict: domain.VerdictApproved,
		}},
	}
	worker := liveWorker()
	worker.ReviewerHarness = domain.ReviewerClaudeCode
	worker.ReviewerConfig = domain.AgentConfig{Model: "gpt-5"}
	launcher := &fakeLauncher{alive: true, handle: "review-mer-2"}
	eng := newEngineForTest(store, fakeSessions{rec: worker, ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	res, err := trigger(context.Background(), eng, "mer-1", domain.ReviewerClaudeCode, domain.AgentConfig{Model: "gpt-5-mini"})
	if err != nil {
		t.Fatalf("Trigger: %v", err)
	}
	if !res.Created {
		t.Fatalf("expected new run for config override: %+v", res)
	}
	if !launcher.destroyed || launcher.destroyedHandle != "review-mer-1" {
		t.Fatalf("expected old reviewer pane destroyed after replacement launch: %+v", launcher)
	}
	if !launcher.spawned || launcher.notified {
		t.Fatalf("config override should relaunch, not notify existing pane: %+v", launcher)
	}
	if got := launcher.gotSpec.AgentConfig.Model; got != "gpt-5-mini" {
		t.Fatalf("spawn config model = %q, want gpt-5-mini", got)
	}
	if store.review.AgentSessionID != "" {
		t.Fatalf("replacement should clear stale native session id when launch reports none, got %q", store.review.AgentSessionID)
	}
}

// A live pane or resumed native session keeps the model it started with, so a
// reviewer model that changed since the last launch (here the worker's own
// reviewer config, with no trigger override) relaunches without resuming.
func TestTriggerChangedReviewerModelStartsFreshReviewer(t *testing.T) {
	for _, tc := range []struct {
		name      string
		lastModel string
		wantFresh bool
	}{
		{name: "changed", lastModel: "model-a", wantFresh: true},
		{name: "unchanged", lastModel: "model-b", wantFresh: false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			store := &fakeStore{
				review: &domain.Review{ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode, ReviewerHandleID: "review-mer-1", AgentSessionID: "native-reviewer-1", ReviewerLaunchID: "launch-1"},
				runs: []domain.ReviewRun{{
					ID: "run-1", SessionID: "mer-1", PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha0",
					Harness: domain.ReviewerClaudeCode, LaunchID: "launch-1", ReviewerModel: tc.lastModel,
					Status: domain.ReviewRunCompleted, Verdict: domain.VerdictApproved,
				}},
			}
			worker := liveWorker()
			worker.ReviewerHarness = domain.ReviewerClaudeCode
			worker.ReviewerConfig = domain.AgentConfig{Model: "model-b"}
			launcher := &fakeLauncher{alive: true, handle: "review-mer-1"}
			eng := newEngineForTest(store, fakeSessions{rec: worker, ok: true}, prAt("sha1"), fakeProjects{}, launcher)

			if _, err := trigger(context.Background(), eng, "mer-1", "", domain.AgentConfig{}); err != nil {
				t.Fatalf("Trigger: %v", err)
			}
			if !tc.wantFresh {
				if launcher.spawned || !launcher.notified {
					t.Fatalf("unchanged model should notify the live pane: %+v", launcher)
				}
				return
			}
			if !launcher.spawned || launcher.notified {
				t.Fatalf("changed model should relaunch, not notify the live pane: %+v", launcher)
			}
			if got := launcher.gotSpec.AgentSessionID; got != "" {
				t.Fatalf("changed model resumed native session %q", got)
			}
			if got := launcher.gotSpec.AgentConfig.Model; got != "model-b" {
				t.Fatalf("spawn model = %q, want model-b", got)
			}
			if store.review.AgentSessionID != "" {
				t.Fatalf("stale native session id kept: %q", store.review.AgentSessionID)
			}
		})
	}
}

// A changed model must not replace a reviewer that is still running another
// PR's pass: that would kill the running review, which is not restarted. The
// new task queues behind it on the live pane.
func TestTriggerChangedReviewerModelKeepsRunningReviewer(t *testing.T) {
	store := &fakeStore{
		review: &domain.Review{ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode, ReviewerHandleID: "review-mer-1", AgentSessionID: "native-reviewer-1", ReviewerLaunchID: "launch-1"},
		runs: []domain.ReviewRun{{
			ID: "run-a", SessionID: "mer-1", PRURL: "https://github.com/o/r/pull/2", TargetSHA: "sha-a",
			Harness: domain.ReviewerClaudeCode, LaunchID: "launch-1", ReviewerModel: "model-a",
			Status: domain.ReviewRunRunning,
		}},
	}
	worker := liveWorker()
	worker.ReviewerHarness = domain.ReviewerClaudeCode
	worker.ReviewerConfig = domain.AgentConfig{Model: "model-b"}
	launcher := &fakeLauncher{alive: true, handle: "review-mer-1"}
	prs := fakePRs{prs: []domain.PullRequest{
		{URL: "https://github.com/o/r/pull/1", Number: 1, HeadSHA: "sha1"},
		{URL: "https://github.com/o/r/pull/2", Number: 2, HeadSHA: "sha-a"},
	}}
	eng := newEngineForTest(store, fakeSessions{rec: worker, ok: true}, prs, fakeProjects{}, launcher)

	if _, err := trigger(context.Background(), eng, "mer-1", "", domain.AgentConfig{}); err != nil {
		t.Fatalf("Trigger: %v", err)
	}
	if launcher.spawned || launcher.destroyed || !launcher.notified {
		t.Fatalf("running reviewer should be notified, not replaced: %+v", launcher)
	}
	for _, run := range store.runs {
		if run.ID == "run-a" && run.Status != domain.ReviewRunRunning {
			t.Fatalf("running pass on PR 2 changed to %q", run.Status)
		}
		// The kept pane serves the new pass on its own model.
		if run.ID != "run-a" && run.ReviewerModel != "model-a" {
			t.Fatalf("queued pass recorded model %q, want the serving model-a", run.ReviewerModel)
		}
	}

	// Once both passes end, the model change still applies: the next pass
	// starts a fresh reviewer instead of resuming the model-a session.
	for i := range store.runs {
		store.runs[i].Status = domain.ReviewRunCompleted
		store.runs[i].Verdict = domain.VerdictApproved
	}
	prs.prs[0].HeadSHA = "sha2"
	launcher.notified, launcher.spawned, launcher.destroyed = false, false, false
	if _, err := trigger(context.Background(), eng, "mer-1", "", domain.AgentConfig{}); err != nil {
		t.Fatalf("second Trigger: %v", err)
	}
	if !launcher.spawned || launcher.notified {
		t.Fatalf("changed model should relaunch after the running pass ends: %+v", launcher)
	}
	if got := launcher.gotSpec.AgentSessionID; got != "" {
		t.Fatalf("relaunch resumed native session %q", got)
	}
	if got := launcher.gotSpec.AgentConfig.Model; got != "model-b" {
		t.Fatalf("relaunch model = %q, want model-b", got)
	}
}

func TestTriggerConfigOverrideRollbackUpsertFailureKeepsReplacementHandleTracked(t *testing.T) {
	store := &fakeStore{
		review:        &domain.Review{ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode, ReviewerHandleID: "review-mer-1", AgentSessionID: "native-reviewer-1"},
		upsertErr:     errors.New("rollback failed"),
		upsertErrCall: 4,
		runs: []domain.ReviewRun{{
			ID: "run-1", SessionID: "mer-1", PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha1",
			Harness: domain.ReviewerClaudeCode,
			Status:  domain.ReviewRunCompleted, Verdict: domain.VerdictApproved,
		}},
	}
	worker := liveWorker()
	worker.ReviewerHarness = domain.ReviewerClaudeCode
	worker.ReviewerConfig = domain.AgentConfig{Model: "gpt-5"}
	launcher := &fakeLauncher{alive: true, handle: "review-mer-2", destroyErr: errors.New("destroy old failed"), destroyErrCall: 1}
	eng := newEngineForTest(store, fakeSessions{rec: worker, ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	if _, err := trigger(context.Background(), eng, "mer-1", domain.ReviewerClaudeCode, domain.AgentConfig{Model: "gpt-5-mini"}); err == nil || !strings.Contains(err.Error(), "rollback review row") {
		t.Fatalf("Trigger error = %v, want rollback review row failure", err)
	}
	if store.review == nil || store.review.ReviewerHandleID != "review-mer-2" || store.review.AgentSessionID != "" {
		t.Fatalf("stored review row = %+v, want replacement handle to remain authoritative", store.review)
	}
	if launcher.destroyCalls != 1 || launcher.destroyedHandle != "review-mer-1" {
		t.Fatalf("launcher destroy calls = %d handle=%q, want only failed old-handle destroy", launcher.destroyCalls, launcher.destroyedHandle)
	}
}

func TestTriggerConfigOverrideDestroyPreviousFailureRestoresOldNativeSessionID(t *testing.T) {
	store := &fakeStore{
		review: &domain.Review{ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode, ReviewerHandleID: "review-mer-1", AgentSessionID: "native-reviewer-1"},
		runs: []domain.ReviewRun{{
			ID: "run-1", SessionID: "mer-1", PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha1",
			Harness: domain.ReviewerClaudeCode,
			Status:  domain.ReviewRunCompleted, Verdict: domain.VerdictApproved,
		}},
	}
	worker := liveWorker()
	worker.ReviewerHarness = domain.ReviewerClaudeCode
	worker.ReviewerConfig = domain.AgentConfig{Model: "gpt-5"}
	launcher := &fakeLauncher{alive: true, handle: "review-mer-2", destroyErr: errors.New("destroy old failed"), destroyErrCall: 1}
	eng := newEngineForTest(store, fakeSessions{rec: worker, ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	if _, err := trigger(context.Background(), eng, "mer-1", domain.ReviewerClaudeCode, domain.AgentConfig{Model: "gpt-5-mini"}); err == nil || !strings.Contains(err.Error(), "destroy previous reviewer") {
		t.Fatalf("Trigger error = %v, want destroy previous reviewer failure", err)
	}
	if store.review == nil || store.review.ReviewerHandleID != "review-mer-1" || store.review.AgentSessionID != "native-reviewer-1" {
		t.Fatalf("stored review row = %+v, want rollback to old handle and native session id", store.review)
	}
}

func TestTriggerConfigOverrideFinalUpsertFailurePreservesStoredReviewerHandle(t *testing.T) {
	store := &fakeStore{
		review:        &domain.Review{ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode, ReviewerHandleID: "review-mer-1", AgentSessionID: "native-reviewer-1"},
		upsertErr:     errors.New("write failed"),
		upsertErrCall: 3,
		runs: []domain.ReviewRun{{
			ID: "run-1", SessionID: "mer-1", PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha1",
			Harness: domain.ReviewerClaudeCode,
			Status:  domain.ReviewRunCompleted, Verdict: domain.VerdictApproved,
		}},
	}
	worker := liveWorker()
	worker.ReviewerHarness = domain.ReviewerClaudeCode
	worker.ReviewerConfig = domain.AgentConfig{Model: "gpt-5"}
	launcher := &fakeLauncher{alive: true, handle: "review-mer-2"}
	eng := newEngineForTest(store, fakeSessions{rec: worker, ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	if _, err := trigger(context.Background(), eng, "mer-1", domain.ReviewerClaudeCode, domain.AgentConfig{Model: "gpt-5-mini"}); err == nil || !strings.Contains(err.Error(), "write failed") {
		t.Fatalf("Trigger error = %v, want final upsert failure", err)
	}
	if !launcher.spawned || !launcher.destroyed || launcher.destroyedHandle != "review-mer-2" {
		t.Fatalf("replacement reviewer should be cleaned up after upsert failure: %+v", launcher)
	}
	if store.review == nil || store.review.ReviewerHandleID != "review-mer-1" || store.review.AgentSessionID != "" {
		t.Fatalf("stored review row = %+v, want old handle retained with cleared stale native id", store.review)
	}
}

func TestTriggerConfigOverridePreflightFailurePreservesRunningReviewer(t *testing.T) {
	store := &fakeStore{
		review: &domain.Review{ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode, ReviewerHandleID: "review-mer-1", AgentSessionID: "native-reviewer-1"},
		runs: []domain.ReviewRun{{
			ID: "run-1", SessionID: "mer-1", PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha1",
			Harness: domain.ReviewerClaudeCode,
			Status:  domain.ReviewRunRunning, Verdict: domain.VerdictNone,
		}},
	}
	worker := liveWorker()
	worker.ReviewerHarness = domain.ReviewerClaudeCode
	worker.ReviewerConfig = domain.AgentConfig{Model: "gpt-5"}
	launcher := &fakeLauncher{alive: true, preflightErr: errors.New("missing binary")}
	eng := newEngineForTest(store, fakeSessions{rec: worker, ok: true}, prAt("sha2"), fakeProjects{}, launcher)

	if _, err := trigger(context.Background(), eng, "mer-1", domain.ReviewerClaudeCode, domain.AgentConfig{Model: "gpt-5-mini"}); err == nil || !strings.Contains(err.Error(), "reviewer preflight") {
		t.Fatalf("Trigger error = %v, want reviewer preflight failure", err)
	}
	if !launcher.preflighted || launcher.destroyed || launcher.notified || launcher.spawned {
		t.Fatalf("replacement should fail before touching the live reviewer: %+v", launcher)
	}
	if got := store.runs[0]; got.Status != domain.ReviewRunRunning {
		t.Fatalf("running review should remain active, got %+v", got)
	}
	if len(store.runs) != 2 || store.runs[1].Status != domain.ReviewRunFailed {
		t.Fatalf("runs = %+v, want old running run plus failed replacement run", store.runs)
	}
}

func TestTriggerConfigOverrideLaunchFailurePreservesRunningReviewer(t *testing.T) {
	store := &fakeStore{
		review: &domain.Review{ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode, ReviewerHandleID: "review-mer-1", AgentSessionID: "native-reviewer-1"},
		runs: []domain.ReviewRun{{
			ID: "run-1", SessionID: "mer-1", PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha1",
			Harness: domain.ReviewerClaudeCode,
			Status:  domain.ReviewRunRunning, Verdict: domain.VerdictNone,
		}},
	}
	worker := liveWorker()
	worker.ReviewerHarness = domain.ReviewerClaudeCode
	worker.ReviewerConfig = domain.AgentConfig{Model: "gpt-5"}
	launcher := &fakeLauncher{alive: true, spawnErr: errors.New("create failed")}
	eng := newEngineForTest(store, fakeSessions{rec: worker, ok: true}, prAt("sha2"), fakeProjects{}, launcher)

	if _, err := trigger(context.Background(), eng, "mer-1", domain.ReviewerClaudeCode, domain.AgentConfig{Model: "gpt-5-mini"}); err == nil || !strings.Contains(err.Error(), "launch reviewer") {
		t.Fatalf("Trigger error = %v, want launch failure", err)
	}
	if !launcher.preflighted || !launcher.spawned || launcher.destroyed || launcher.notified {
		t.Fatalf("replacement should fail without cancelling the live reviewer state first: %+v", launcher)
	}
	if got := store.runs[0]; got.Status != domain.ReviewRunRunning {
		t.Fatalf("running review should remain active, got %+v", got)
	}
	if len(store.runs) != 2 || store.runs[1].Status != domain.ReviewRunFailed {
		t.Fatalf("runs = %+v, want old running run plus failed replacement run", store.runs)
	}
}

func TestTriggerRejectsInvalidReviewerConfig(t *testing.T) {
	eng := newEngineForTest(&fakeStore{}, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, &fakeLauncher{})
	if _, err := trigger(context.Background(), eng, "mer-1", "", domain.AgentConfig{Mode: "turbo"}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("err = %v, want ErrInvalid", err)
	}
}

func TestTriggerConfigOverrideWhileSameCommitRunningRestartsReview(t *testing.T) {
	store := &fakeStore{
		review: &domain.Review{ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode, ReviewerHandleID: "review-mer-1", AgentSessionID: "native-reviewer-1"},
		runs: []domain.ReviewRun{{
			ID: "run-1", SessionID: "mer-1", PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha1",
			Harness: domain.ReviewerClaudeCode,
			Status:  domain.ReviewRunRunning, Verdict: domain.VerdictNone,
		}},
	}
	worker := liveWorker()
	worker.ReviewerHarness = domain.ReviewerClaudeCode
	worker.ReviewerConfig = domain.AgentConfig{Model: "gpt-5"}
	launcher := &fakeLauncher{alive: true, handle: "review-mer-2"}
	eng := newEngineForTest(store, fakeSessions{rec: worker, ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	res, err := trigger(context.Background(), eng, "mer-1", domain.ReviewerClaudeCode, domain.AgentConfig{Model: "gpt-5-mini"})
	if err != nil {
		t.Fatalf("Trigger: %v", err)
	}
	if !res.Created || res.Run.ID != "run-1" {
		t.Fatalf("expected running same-commit config override to restart the existing run as a fresh pass: %+v", res)
	}
	if !launcher.spawned || launcher.notified {
		t.Fatalf("config override should relaunch, not reuse running pane: %+v", launcher)
	}
	if got := launcher.gotSpec.AgentConfig.Model; got != "gpt-5-mini" {
		t.Fatalf("spawn config model = %q, want gpt-5-mini", got)
	}
	if got := store.runs[0]; got.Status != domain.ReviewRunRunning {
		t.Fatalf("running run should stay active in storage while the pane restarts, got %+v", got)
	}
	if len(store.runs) != 1 {
		t.Fatalf("runs = %+v, want the existing running run to be reused", store.runs)
	}
}

func TestTriggerReusesRunningRowWithNoVerdict(t *testing.T) {
	store := &fakeStore{
		review: &domain.Review{ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode, ReviewerHandleID: "review-mer-1", AgentSessionID: "native-reviewer-1"},
		runs:   []domain.ReviewRun{{ID: "run-1", SessionID: "mer-1", PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha1", Status: domain.ReviewRunRunning}},
	}
	launcher := &fakeLauncher{alive: true, handle: "review-mer-2"}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	res, err := trigger(context.Background(), eng, "mer-1", "", domain.AgentConfig{})
	if err != nil {
		t.Fatalf("Trigger: %v", err)
	}
	if res.Created || res.Run.ID != "run-1" {
		t.Fatalf("expected reuse of the running review for the same commit: %+v", res)
	}
	if launcher.spawned || launcher.notified {
		t.Fatalf("running same-commit review should not relaunch: %+v", launcher)
	}
	if got := store.runs[0]; got.Status != domain.ReviewRunRunning {
		t.Fatalf("running row should remain running, got %+v", got)
	}
}

func TestTriggerRetriesRunningRowWhenReviewerDead(t *testing.T) {
	store := &fakeStore{
		review: &domain.Review{ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode, ReviewerHandleID: "review-mer-1", AgentSessionID: "native-reviewer-1"},
		runs:   []domain.ReviewRun{{ID: "run-1", SessionID: "mer-1", PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha1", Status: domain.ReviewRunRunning}},
	}
	launcher := &fakeLauncher{alive: false, handle: "review-mer-1"}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	res, err := trigger(context.Background(), eng, "mer-1", "", domain.AgentConfig{})
	if err != nil {
		t.Fatalf("Trigger: %v", err)
	}
	if !res.Created || res.Run.ID == "run-1" {
		t.Fatalf("expected stale running review to be retried with a new run: %+v", res)
	}
	if !launcher.spawned || launcher.notified {
		t.Fatalf("expected reviewer relaunch for stale running row: %+v", launcher)
	}
	if store.runs[0].Status != domain.ReviewRunFailed || store.runs[0].FailureReason != domain.ReviewFailureProcessExited {
		t.Fatalf("stale running row = %+v, want failed process_exited", store.runs[0])
	}
	if len(store.runs) != 2 || store.runs[1].Status != domain.ReviewRunRunning {
		t.Fatalf("runs = %+v, want cancelled old run and new running run", store.runs)
	}
}

func TestTriggerRetriesTerminalRowWithNoVerdict(t *testing.T) {
	store := &fakeStore{
		review: &domain.Review{ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode, ReviewerHandleID: "review-mer-1", AgentSessionID: "native-reviewer-1"},
		runs: []domain.ReviewRun{{
			ID: "run-empty-verdict", SessionID: "mer-1", PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha1",
			Status: domain.ReviewRunCompleted, Verdict: domain.VerdictNone,
		}},
	}
	launcher := &fakeLauncher{handle: "review-mer-2"}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	res, err := trigger(context.Background(), eng, "mer-1", "", domain.AgentConfig{})
	if err != nil {
		t.Fatalf("Trigger: %v", err)
	}
	if !res.Created || res.Run.ID == "run-empty-verdict" {
		t.Fatalf("expected retry to create a new run, got %+v", res)
	}
	if len(store.runs) != 2 || !launcher.spawned || launcher.restored || launcher.notified {
		t.Fatalf("expected fresh launch/run after terminal empty-verdict row: launcher=%+v runs=%+v", launcher, store.runs)
	}
}

func TestTriggerReusesReviewerOnNewCommit(t *testing.T) {
	store := &fakeStore{
		review: &domain.Review{ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode, ReviewerHandleID: "review-mer-1", AgentSessionID: "native-reviewer-1"},
		runs:   []domain.ReviewRun{{ID: "run-0", SessionID: "mer-1", PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha0", Status: domain.ReviewRunCompleted}},
	}
	launcher := &fakeLauncher{alive: true}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	res, err := trigger(context.Background(), eng, "mer-1", "", domain.AgentConfig{})
	if err != nil {
		t.Fatalf("Trigger: %v", err)
	}
	if launcher.spawned || !launcher.notified {
		t.Fatalf("expected live reviewer process to be notified: %+v", launcher)
	}
	if launcher.preflighted {
		t.Fatal("expected live reviewer process not to be preflighted")
	}
	if !res.Created || res.Run.TargetSHA != "sha1" || len(store.runs) != 2 {
		t.Fatalf("expected a new run for sha1: res=%+v runs=%+v", res, store.runs)
	}
}

func TestTriggerSupersedesOlderRunningRunOnNewCommit(t *testing.T) {
	store := &fakeStore{
		review: &domain.Review{ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode, ReviewerHandleID: "review-mer-1", AgentSessionID: "native-reviewer-1"},
		runs:   []domain.ReviewRun{{ID: "run-old", SessionID: "mer-1", PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha0", Status: domain.ReviewRunRunning}},
	}
	launcher := &fakeLauncher{alive: true, handle: "review-mer-1"}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	res, err := trigger(context.Background(), eng, "mer-1", "", domain.AgentConfig{})
	if err != nil {
		t.Fatalf("Trigger: %v", err)
	}
	if !res.Created || res.Run.TargetSHA != "sha1" {
		t.Fatalf("expected new run for new commit, got %+v", res)
	}
	if old := store.runs[0]; old.ID != "run-old" || old.Status != domain.ReviewRunSuperseded || old.EndedAt == nil {
		t.Fatalf("expected older running run to be superseded, got %+v", old)
	}
	if launcher.spawned || !launcher.notified {
		t.Fatalf("expected reviewer process to be notified for new commit: %+v", launcher)
	}
}

func TestTriggerReusesRunningReviewerBeforeAgentSessionIDRecorded(t *testing.T) {
	store := &fakeStore{
		review: &domain.Review{ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode, ReviewerHandleID: "review-mer-1"},
		runs:   []domain.ReviewRun{{ID: "run-old", SessionID: "mer-1", PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha0", Status: domain.ReviewRunRunning}},
	}
	launcher := &fakeLauncher{alive: true, handle: "review-mer-1"}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	if _, err := trigger(context.Background(), eng, "mer-1", "", domain.AgentConfig{}); err != nil {
		t.Fatalf("Trigger: %v", err)
	}
	if !launcher.notified || launcher.spawned {
		t.Fatalf("expected running reviewer pane reused before native session id is recorded: %+v", launcher)
	}
}

func TestTriggerRestoresWhenRecordedReviewerDead(t *testing.T) {
	store := &fakeStore{
		review: &domain.Review{ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode, ReviewerHandleID: "review-mer-1", AgentSessionID: "native-reviewer-1"},
		runs:   []domain.ReviewRun{{ID: "run-0", SessionID: "mer-1", PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha0", Status: domain.ReviewRunCompleted}},
	}
	launcher := &fakeLauncher{alive: false, handle: "review-mer-1"}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	if _, err := trigger(context.Background(), eng, "mer-1", "", domain.AgentConfig{}); err != nil {
		t.Fatalf("Trigger: %v", err)
	}
	if !launcher.spawned || launcher.restored || launcher.notified {
		t.Fatalf("expected spawn when reviewer dead: %+v", launcher)
	}
}

func TestTriggerSpawnsFreshPassForNonReusableReviewer(t *testing.T) {
	store := &fakeStore{
		review: &domain.Review{ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerAuggie, ReviewerHandleID: "review-mer-1"},
		runs:   []domain.ReviewRun{{ID: "run-0", SessionID: "mer-1", PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha0", Status: domain.ReviewRunCompleted}},
	}
	launcher := &fakeLauncher{alive: true, handle: "review-mer-1", reusableSet: true, reusable: false}
	projects := fakeProjects{cfg: domain.ProjectConfig{Reviewers: []domain.ReviewerConfig{{Harness: domain.ReviewerAuggie}}}}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), projects, launcher)

	res, err := trigger(context.Background(), eng, "mer-1", "", domain.AgentConfig{})
	if err != nil {
		t.Fatalf("Trigger: %v", err)
	}
	if !res.Created || res.Run.TargetSHA != "sha1" {
		t.Fatalf("expected a fresh review run for sha1, got %+v", res)
	}
	if !launcher.spawned || launcher.restored || launcher.notified || launcher.aliveChecked {
		t.Fatalf("Auggie reviewer should spawn fresh without alive/restore/notify reuse: %+v", launcher)
	}
	if launcher.gotSpec.Harness != domain.ReviewerAuggie {
		t.Fatalf("spawn harness = %q, want auggie", launcher.gotSpec.Harness)
	}
}

func TestTriggerRespawnsLivePaneWithoutReviewerAgentSession(t *testing.T) {
	store := &fakeStore{
		review: &domain.Review{ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode, ReviewerHandleID: "review-mer-1"},
		runs:   []domain.ReviewRun{{ID: "run-0", SessionID: "mer-1", PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha0", Status: domain.ReviewRunCompleted}},
	}
	launcher := &fakeLauncher{alive: true, handle: "review-mer-1"}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	if _, err := trigger(context.Background(), eng, "mer-1", "", domain.AgentConfig{}); err != nil {
		t.Fatalf("Trigger: %v", err)
	}
	if !launcher.spawned || launcher.notified {
		t.Fatalf("expected spawn when live pane has no native reviewer session id: %+v", launcher)
	}
}

func TestTriggerReplacesLivePaneWithOutdatedLaunchPolicy(t *testing.T) {
	store := &fakeStore{
		review: &domain.Review{
			ID:               "rev-1",
			SessionID:        "mer-1",
			Harness:          domain.ReviewerAgy,
			ReviewerHandleID: "review-mer-1",
			ReviewerLaunchID: "launch-old",
		},
		runs: []domain.ReviewRun{{
			ID:        "run-old",
			ReviewID:  "rev-1",
			SessionID: "mer-1",
			Harness:   domain.ReviewerAgy,
			LaunchID:  "launch-old",
			PRURL:     "https://github.com/o/r/pull/1",
			TargetSHA: "sha0",
			Status:    domain.ReviewRunRunning,
		}},
	}
	launcher := &fakeLauncher{alive: true, handle: "review-mer-1", policyStale: true}
	projects := fakeProjects{cfg: domain.ProjectConfig{Reviewers: []domain.ReviewerConfig{{Harness: domain.ReviewerAgy}}}}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), projects, launcher)

	if _, err := trigger(context.Background(), eng, "mer-1", "", domain.AgentConfig{}); err != nil {
		t.Fatalf("Trigger: %v", err)
	}
	if !launcher.spawned || launcher.notified {
		t.Fatalf("stale-policy pane must be replaced via Spawn, not Notify: %+v", launcher)
	}
}

func TestReadoptRejectsLivePaneWithOutdatedLaunchPolicy(t *testing.T) {
	review := domain.Review{
		ID:               "rev-1",
		SessionID:        "mer-1",
		Harness:          domain.ReviewerAgy,
		ReviewerHandleID: "review-mer-1",
		ReviewerLaunchID: "launch-old",
	}
	run := domain.ReviewRun{
		ID:        "run-old",
		ReviewID:  "rev-1",
		SessionID: "mer-1",
		Harness:   domain.ReviewerAgy,
		LaunchID:  "launch-old",
		Status:    domain.ReviewRunRunning,
	}
	launcher := &fakeLauncher{alive: true, handle: "review-mer-1", policyStale: true}
	eng := newEngineForTest(&fakeStore{}, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, launcher)
	if eng.readoptable(context.Background(), run, review, map[string]reviewerProbe{}) {
		t.Fatal("stale-policy pane must not be readopted across daemon restart")
	}
	launcher.policyStale = false
	if !eng.readoptable(context.Background(), run, review, map[string]reviewerProbe{}) {
		t.Fatal("current-policy pane should remain readoptable across daemon restart")
	}
}

// staleAgyPaneServingOtherPR is a live Agy pane with an outdated launch policy
// that is still running a model-a pass on PR 2 while PR 1 needs review.
func staleAgyPaneServingOtherPR() (*fakeStore, domain.SessionRecord, fakePRs, *fakeLauncher) {
	store := &fakeStore{
		review: &domain.Review{ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerAgy, ReviewerHandleID: "review-mer-1", ReviewerLaunchID: "launch-old"},
		runs: []domain.ReviewRun{{
			ID: "run-pr2", ReviewID: "rev-1", SessionID: "mer-1", PRURL: "https://github.com/o/r/pull/2", TargetSHA: "sha2",
			Harness: domain.ReviewerAgy, LaunchID: "launch-old", ReviewerModel: "model-a",
			Status: domain.ReviewRunRunning,
		}, {
			ID: "run-pr1-old", ReviewID: "rev-1", SessionID: "mer-1", PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha0",
			Harness: domain.ReviewerAgy, LaunchID: "launch-old", ReviewerModel: "model-a",
			Status: domain.ReviewRunRunning,
		}},
	}
	worker := liveWorker()
	worker.ReviewerHarness = domain.ReviewerAgy
	worker.ReviewerConfig = domain.AgentConfig{Model: "model-b"}
	prs := fakePRs{prs: []domain.PullRequest{
		{URL: "https://github.com/o/r/pull/1", Number: 1, HeadSHA: "sha1"},
		{URL: "https://github.com/o/r/pull/2", Number: 2, HeadSHA: "sha2"},
	}}
	return store, worker, prs, &fakeLauncher{alive: true, handle: "review-mer-1", policyStale: true}
}

// Replacing an outdated pane kills every pass it serves, not only the ones due
// in this trigger. A pass on another PR restarts on the replacement, and every
// pass records the replacement's configured model, not the killed pane's.
func TestTriggerStaleLaunchPolicyRestartsPassesServedByReplacedPane(t *testing.T) {
	store, worker, prs, launcher := staleAgyPaneServingOtherPR()
	store.review.ReviewerHandleID = "ptyhost-v1:review-mer-1"
	eng := newEngineForTest(store, fakeSessions{rec: worker, ok: true}, prs, fakeProjects{}, launcher)

	if _, err := trigger(context.Background(), eng, "mer-1", "", domain.AgentConfig{}); err != nil {
		t.Fatalf("Trigger: %v", err)
	}
	if !launcher.spawned || launcher.notified {
		t.Fatalf("stale-policy pane must be replaced via Spawn, not Notify: %+v", launcher)
	}
	if launcher.gotSpec.ReplaceTerminalHandleID != "ptyhost-v1:review-mer-1" || launcher.destroyed {
		t.Fatalf("native pane must be replaced during Spawn only: %+v", launcher)
	}
	newLaunch := launcher.gotSpec.LaunchID
	if newLaunch == "" || newLaunch == "launch-old" {
		t.Fatalf("replacement launch id = %q", newLaunch)
	}
	queued := map[string]string{}
	for _, task := range launcher.gotSpec.ReviewQueue {
		queued[task.PRURL] = task.TargetSHA
	}
	if len(launcher.gotSpec.ReviewQueue) != 2 || queued[prs.prs[0].URL] != "sha1" || queued[prs.prs[1].URL] != "sha2" {
		t.Fatalf("replacement queue = %+v, want only the two current heads", launcher.gotSpec.ReviewQueue)
	}
	if len(store.runs) != 3 {
		t.Fatalf("runs = %+v, want the old and new PR 1 passes and the restarted PR 2 pass", store.runs)
	}
	for _, run := range store.runs {
		if run.ID == "run-pr1-old" {
			if run.Status != domain.ReviewRunSuperseded || run.LaunchID != "launch-old" {
				t.Fatalf("old PR 1 pass = %s on %q, want superseded on the old launch", run.Status, run.LaunchID)
			}
			continue
		}
		if run.Status != domain.ReviewRunRunning || run.LaunchID != newLaunch {
			t.Fatalf("run %s = %s on %q, want running on the replacement %q", run.ID, run.Status, run.LaunchID, newLaunch)
		}
		if run.ReviewerModel != "model-b" {
			t.Fatalf("run %s recorded model %q, want the replacement's model-b", run.ID, run.ReviewerModel)
		}
	}
}

func TestTargetedTriggerSkipsSupersededSiblingDuringPolicyReplacement(t *testing.T) {
	store, worker, prs, launcher := staleAgyPaneServingOtherPR()
	prs.prs[1].HeadSHA = "sha3"
	engine := newEngineForTest(store, fakeSessions{rec: worker, ok: true}, prs, fakeProjects{}, launcher)
	if _, err := engine.TriggerWithOptions(t.Context(), worker.ID, TriggerOptions{PRURL: prs.prs[0].URL}); err != nil {
		t.Fatalf("Trigger: %v", err)
	}
	queue := launcher.gotSpec.ReviewQueue
	if len(queue) != 1 || queue[0].PRURL != prs.prs[0].URL || queue[0].TargetSHA != "sha1" {
		t.Fatalf("replacement queue = %+v, want only PR 1's current head", queue)
	}
	for _, run := range store.runs {
		if run.ID == "run-pr2" && (run.Status != domain.ReviewRunSuperseded || run.LaunchID != "launch-old") {
			t.Fatalf("old PR 2 pass = %s on %q, want superseded on the old launch", run.Status, run.LaunchID)
		}
	}
}

// When the replacement fails to start after Spawn already cleared the stable
// handle, the restarted pass must not be put back on the dead pane.
func TestTriggerStaleLaunchPolicySpawnFailureSettlesPassesOnDeadPane(t *testing.T) {
	for _, tc := range []struct {
		name       string
		paneKilled bool
		want       domain.ReviewRunStatus
		wantLaunch string
	}{
		{name: "previous pane killed", paneKilled: true, want: domain.ReviewRunFailed},
		{name: "previous pane alive", paneKilled: false, want: domain.ReviewRunRunning, wantLaunch: "launch-old"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			store, worker, prs, launcher := staleAgyPaneServingOtherPR()
			launcher.spawnErr = errors.New("spawn failed")
			if tc.paneKilled {
				// The real launcher destroys the pane on the handle before
				// starting the replacement.
				launcher.onSpawn = func(LaunchSpec) { launcher.alive, launcher.spawned = false, false }
			}
			eng := newEngineForTest(store, fakeSessions{rec: worker, ok: true}, prs, fakeProjects{}, launcher)

			if _, err := trigger(context.Background(), eng, "mer-1", "", domain.AgentConfig{}); err == nil {
				t.Fatal("Trigger succeeded, want launch failure")
			}
			for _, run := range store.runs {
				if run.ID != "run-pr2" && run.ID != "run-pr1-old" {
					continue
				}
				if run.Status != tc.want {
					t.Fatalf("run %s = %s, want %s", run.ID, run.Status, tc.want)
				}
				if tc.wantLaunch != "" && run.LaunchID != tc.wantLaunch {
					t.Fatalf("run %s launch = %q, want %q", run.ID, run.LaunchID, tc.wantLaunch)
				}
			}
		})
	}
}

// When the request context is canceled after Spawn already destroyed the old
// pane, the rollback liveness probe must still run with a live context so the
// restarted pass fails instead of reverting onto the dead launch.
func TestTriggerStaleLaunchPolicyCanceledSpawnFailureSettlesPasses(t *testing.T) {
	store, worker, prs, launcher := staleAgyPaneServingOtherPR()
	ctx, cancel := context.WithCancel(context.Background())
	launcher.spawnErr = context.Canceled
	launcher.onSpawn = func(LaunchSpec) {
		launcher.alive, launcher.spawned = false, false
		cancel()
	}
	launcher.onAlive = func(probeCtx context.Context) error {
		return probeCtx.Err()
	}
	eng := newEngineForTest(store, fakeSessions{rec: worker, ok: true}, prs, fakeProjects{}, launcher)

	if _, err := trigger(ctx, eng, "mer-1", "", domain.AgentConfig{}); err == nil {
		t.Fatal("Trigger succeeded, want launch failure")
	}
	for _, run := range store.runs {
		if run.ID == "run-pr2" && run.Status != domain.ReviewRunFailed {
			t.Fatalf("PR 2 pass = %s, want failed", run.Status)
		}
	}
	if store.review == nil || store.review.ReviewerActivityState != domain.ActivityExited {
		t.Fatalf("restored review = %+v, want activity exited", store.review)
	}
}

// When a DB write fails after Spawn already replaced the stable handle, cleanup
// destroys the replacement pane and must fail restarted passes rather than
// reverting them onto the destroyed previous launch.
func TestTriggerStaleLaunchPolicyPostSpawnFailureSettlesPasses(t *testing.T) {
	store, worker, prs, launcher := staleAgyPaneServingOtherPR()
	store.upsertErr = errors.New("upsert failed")
	store.upsertErrCall = 3
	eng := newEngineForTest(store, fakeSessions{rec: worker, ok: true}, prs, fakeProjects{}, launcher)

	if _, err := trigger(context.Background(), eng, "mer-1", "", domain.AgentConfig{}); err == nil {
		t.Fatal("Trigger succeeded, want post-spawn upsert failure")
	}
	if !launcher.spawned || !launcher.destroyed || launcher.destroyCalls == 0 {
		t.Fatalf("expected spawned replacement handle to be destroyed on post-spawn failure: %+v", launcher)
	}
	for _, run := range store.runs {
		if run.ID == "run-pr2" && run.Status != domain.ReviewRunFailed {
			t.Fatalf("PR 2 pass = %s, want failed", run.Status)
		}
	}
	if store.review == nil || store.review.ReviewerActivityState != domain.ActivityExited {
		t.Fatalf("restored review = %+v, want activity exited", store.review)
	}
}

// A live reviewer pane launched under a previous harness must be respawned under
// the newly-resolved harness, not reused via Notify: the pane's sandbox/
// permissions/env are fixed at Spawn, so reusing a codex pane to serve a
// claude-code review (or vice versa) would run under the wrong profile.
func TestTriggerRespawnsWhenReviewerHarnessChanged(t *testing.T) {
	store := &fakeStore{
		review: &domain.Review{ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerCodex, ReviewerHandleID: "review-mer-1"},
		runs:   []domain.ReviewRun{{ID: "run-0", SessionID: "mer-1", PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha0", Status: domain.ReviewRunCompleted}},
	}
	// Live pane exists (alive), but the worker/project now resolves to claude-code
	// while the pane was launched under codex.
	launcher := &fakeLauncher{alive: true, handle: "review-mer-1"}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	res, err := trigger(context.Background(), eng, "mer-1", "", domain.AgentConfig{})
	if err != nil {
		t.Fatalf("Trigger: %v", err)
	}
	if !launcher.spawned || launcher.restored || launcher.notified {
		t.Fatalf("expected respawn under the new harness, not reuse via notify: %+v", launcher)
	}
	if launcher.gotSpec.Harness != domain.ReviewerClaudeCode {
		t.Fatalf("respawn harness = %q, want claude-code", launcher.gotSpec.Harness)
	}
	if res.Run.Harness != domain.ReviewerClaudeCode {
		t.Fatalf("run harness = %q, want claude-code", res.Run.Harness)
	}
}

// A harness switch observed on a trigger that creates no run (the current
// commit is already reviewed) must NOT advance the recorded harness. The live
// pane keeps running under the previous harness, so recording the new harness
// on this no-created path would make the next trigger read it back as
// prevHarness, match the resolved harness, and reuse (Notify) the stale pane.
func TestTriggerSwitchKillsOldReviewerWhenNothingCreated(t *testing.T) {
	store := &fakeStore{
		review: &domain.Review{ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerCodex, ReviewerHandleID: "review-mer-1"},
		runs: []domain.ReviewRun{{
			ID: "run-1", SessionID: "mer-1", PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha1",
			Status: domain.ReviewRunCompleted, Verdict: domain.VerdictApproved,
		}},
	}
	// Live codex pane; the worker/project now resolves to claude-code.
	launcher := &fakeLauncher{alive: true, handle: "review-mer-1"}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	res, err := trigger(context.Background(), eng, "mer-1", "", domain.AgentConfig{})
	if err != nil {
		t.Fatalf("Trigger: %v", err)
	}
	if res.Created || launcher.spawned || launcher.notified {
		t.Fatalf("already-reviewed commit: expected no launch, got res=%+v launcher=%+v", res, launcher)
	}
	if !launcher.destroyed || launcher.destroyedHandle != "review-mer-1" {
		t.Fatalf("expected old reviewer pane to be destroyed on switch: %+v", launcher)
	}
	if store.review.Harness != domain.ReviewerClaudeCode || store.review.ReviewerHandleID != "" || store.review.AgentSessionID != "" {
		t.Fatalf("recorded active reviewer after switch = %+v, want claude-code with no active pane", store.review)
	}
}

// End-to-end of the blocker: a harness switch seen on a no-run trigger must not
// defeat respawn on the next commit. Before the fix, the eager upsert recorded
// the new harness on the no-created trigger, so the following commit saw
// prevHarness == harness and reused (Notify) the stale old-harness pane.
func TestTriggerRespawnsOnNextCommitAfterHarnessSwitchWithNoRun(t *testing.T) {
	store := &fakeStore{
		review: &domain.Review{ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerCodex, ReviewerHandleID: "review-mer-1"},
		runs: []domain.ReviewRun{{
			ID: "run-1", SessionID: "mer-1", PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha1",
			Status: domain.ReviewRunCompleted, Verdict: domain.VerdictApproved,
		}},
	}
	// Trigger 1: current commit sha1 is already reviewed → no run created, while
	// the worker now resolves to claude-code but the live pane is still codex.
	l1 := &fakeLauncher{alive: true, handle: "review-mer-1"}
	eng1 := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, l1)
	if _, err := trigger(context.Background(), eng1, "mer-1", "", domain.AgentConfig{}); err != nil {
		t.Fatalf("trigger 1: %v", err)
	}
	if l1.spawned || l1.notified {
		t.Fatalf("trigger 1 (nothing new) should not launch: %+v", l1)
	}

	// Trigger 2: a new commit arrives → a run is created. The reviewer must
	// respawn under claude-code, not Notify the stale codex pane.
	l2 := &fakeLauncher{alive: true, handle: "review-mer-1"}
	eng2 := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha2"), fakeProjects{}, l2)
	res, err := trigger(context.Background(), eng2, "mer-1", "", domain.AgentConfig{})
	if err != nil {
		t.Fatalf("trigger 2: %v", err)
	}
	if !res.Created || !l2.spawned || l2.restored || l2.notified {
		t.Fatalf("trigger 2 must respawn under the new harness, not reuse the stale pane: res=%+v launcher=%+v", res, l2)
	}
	if l2.gotSpec.Harness != domain.ReviewerClaudeCode {
		t.Fatalf("respawn harness = %q, want claude-code", l2.gotSpec.Harness)
	}
}

func TestTriggerLaunchFailureRecordsFailedRun(t *testing.T) {
	store := &fakeStore{}
	launcher := &fakeLauncher{spawnErr: fmt.Errorf("claude: %w", ports.ErrAgentBinaryNotFound)}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	if _, err := trigger(context.Background(), eng, "mer-1", "", domain.AgentConfig{}); !errors.Is(err, ports.ErrAgentBinaryNotFound) {
		t.Fatalf("err = %v, want ports.ErrAgentBinaryNotFound", err)
	}
	if store.review == nil || len(store.runs) != 1 {
		t.Fatalf("expected persisted failed review/run: review=%+v runs=%+v", store.review, store.runs)
	}
	run := store.runs[0]
	if run.Status != domain.ReviewRunFailed || run.Verdict != domain.VerdictNone {
		t.Fatalf("run = %+v, want failed with no verdict", run)
	}
	if run.FailureReason != domain.ReviewFailureLaunchFailed || run.Body != "" || run.EndedAt == nil {
		t.Fatalf("run = %+v, want launch_failed with no review body", run)
	}
}

func TestTriggerRetriesAfterFailedRunForSameCommit(t *testing.T) {
	store := &fakeStore{
		review: &domain.Review{ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode, ReviewerHandleID: "review-mer-1", AgentSessionID: "native-reviewer-1"},
		runs:   []domain.ReviewRun{{ID: "run-failed", ReviewID: "rev-1", SessionID: "mer-1", PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha1", Status: domain.ReviewRunFailed}},
	}
	launcher := &fakeLauncher{handle: "review-mer-1"}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	res, err := trigger(context.Background(), eng, "mer-1", "", domain.AgentConfig{})
	if err != nil {
		t.Fatalf("Trigger: %v", err)
	}
	if !res.Created || res.Run.ID == "run-failed" {
		t.Fatalf("expected retry to create a new run, got %+v", res)
	}
	if len(store.runs) != 2 || !launcher.spawned || launcher.restored || launcher.notified {
		t.Fatalf("expected fresh launch/run after failed pass: launcher=%+v runs=%+v", launcher, store.runs)
	}
}

func TestTriggerRetriesAfterCancelledRunForSameCommit(t *testing.T) {
	store := &fakeStore{
		review: &domain.Review{ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode, ReviewerHandleID: "review-mer-1", AgentSessionID: "native-reviewer-1"},
		runs:   []domain.ReviewRun{{ID: "run-cancelled", ReviewID: "rev-1", SessionID: "mer-1", PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha1", Status: domain.ReviewRunCancelled}},
	}
	launcher := &fakeLauncher{handle: "review-mer-1"}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	res, err := trigger(context.Background(), eng, "mer-1", "", domain.AgentConfig{})
	if err != nil {
		t.Fatalf("Trigger: %v", err)
	}
	if !res.Created || res.Run.ID == "run-cancelled" {
		t.Fatalf("expected retry to create a new run, got %+v", res)
	}
	if len(store.runs) != 2 || !launcher.spawned || launcher.restored || launcher.notified {
		t.Fatalf("expected fresh launch/run after cancelled pass: launcher=%+v runs=%+v", launcher, store.runs)
	}
}

func TestAutoTriggerWaitsForNewCommitAfterCancelledRun(t *testing.T) {
	store := &fakeStore{
		review: &domain.Review{ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode, ReviewerHandleID: "review-mer-1", AgentSessionID: "native-reviewer-1"},
		runs:   []domain.ReviewRun{{ID: "run-cancelled", ReviewID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode, PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha1", Status: domain.ReviewRunCancelled}},
	}
	launcher := &fakeLauncher{handle: "review-mer-1"}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	res, err := triggerWithSource(context.Background(), eng, "mer-1", domain.ReviewerClaudeCode, domain.AgentConfig{}, domain.ReviewTriggerAuto)
	if err != nil {
		t.Fatalf("TriggerWithSource: %v", err)
	}
	if res.Created || len(store.runs) != 1 || launcher.spawned || launcher.notified {
		t.Fatalf("cancelled auto-review reran unchanged head: result=%+v launcher=%+v runs=%+v", res, launcher, store.runs)
	}
}

func TestAutoTriggerStopsRetryingAfterThreeFailedRunsOnSameHead(t *testing.T) {
	store := &fakeStore{
		review: &domain.Review{ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode, ReviewerHandleID: "review-mer-1", AgentSessionID: "native-reviewer-1"},
		runs: []domain.ReviewRun{
			{ID: "run-failed-1", ReviewID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode, TriggerSource: domain.ReviewTriggerAuto, PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha1", Status: domain.ReviewRunFailed},
			{ID: "run-failed-2", ReviewID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode, TriggerSource: domain.ReviewTriggerAuto, PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha1", Status: domain.ReviewRunFailed},
			{ID: "run-failed-3", ReviewID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode, TriggerSource: domain.ReviewTriggerAuto, PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha1", Status: domain.ReviewRunFailed},
		},
	}
	launcher := &fakeLauncher{handle: "review-mer-1"}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	res, err := triggerWithSource(context.Background(), eng, "mer-1", domain.ReviewerClaudeCode, domain.AgentConfig{}, domain.ReviewTriggerAuto)
	if err != nil {
		t.Fatalf("TriggerWithSource: %v", err)
	}
	if res.Created || len(store.runs) != 3 || launcher.spawned || launcher.notified {
		t.Fatalf("auto-review retried past the per-head failure cap: result=%+v launcher=%+v runs=%+v", res, launcher, store.runs)
	}
}

func TestAutoReviewHeadBlockedCapsFailedAutoRetriesPerHeadAndHarness(t *testing.T) {
	prURL := "https://github.com/o/r/pull/1"
	harness := domain.ReviewerClaudeCode
	tests := []struct {
		name string
		runs []domain.ReviewRun
		want bool
	}{
		{
			name: "two failed auto runs do not block",
			runs: []domain.ReviewRun{
				{PRURL: prURL, TargetSHA: "sha1", Harness: harness, TriggerSource: domain.ReviewTriggerAuto, Status: domain.ReviewRunFailed},
				{PRURL: prURL, TargetSHA: "sha1", Harness: harness, TriggerSource: domain.ReviewTriggerAuto, Status: domain.ReviewRunFailed},
			},
			want: false,
		},
		{
			name: "three failed auto runs block",
			runs: []domain.ReviewRun{
				{PRURL: prURL, TargetSHA: "sha1", Harness: harness, TriggerSource: domain.ReviewTriggerAuto, Status: domain.ReviewRunFailed},
				{PRURL: prURL, TargetSHA: "sha1", Harness: harness, TriggerSource: domain.ReviewTriggerAuto, Status: domain.ReviewRunFailed},
				{PRURL: prURL, TargetSHA: "sha1", Harness: harness, TriggerSource: domain.ReviewTriggerAuto, Status: domain.ReviewRunFailed},
			},
			want: true,
		},
		{
			name: "other harness does not count toward the cap",
			runs: []domain.ReviewRun{
				{PRURL: prURL, TargetSHA: "sha1", Harness: domain.ReviewerCodex, TriggerSource: domain.ReviewTriggerAuto, Status: domain.ReviewRunFailed},
				{PRURL: prURL, TargetSHA: "sha1", Harness: domain.ReviewerCodex, TriggerSource: domain.ReviewTriggerAuto, Status: domain.ReviewRunFailed},
				{PRURL: prURL, TargetSHA: "sha1", Harness: domain.ReviewerCodex, TriggerSource: domain.ReviewTriggerAuto, Status: domain.ReviewRunFailed},
			},
			want: false,
		},
		{
			name: "other head sha does not count toward the cap",
			runs: []domain.ReviewRun{
				{PRURL: prURL, TargetSHA: "old-sha", Harness: harness, TriggerSource: domain.ReviewTriggerAuto, Status: domain.ReviewRunFailed},
				{PRURL: prURL, TargetSHA: "old-sha", Harness: harness, TriggerSource: domain.ReviewTriggerAuto, Status: domain.ReviewRunFailed},
				{PRURL: prURL, TargetSHA: "old-sha", Harness: harness, TriggerSource: domain.ReviewTriggerAuto, Status: domain.ReviewRunFailed},
			},
			want: false,
		},
		{
			name: "manual failures do not count toward the cap",
			runs: []domain.ReviewRun{
				{PRURL: prURL, TargetSHA: "sha1", Harness: harness, TriggerSource: domain.ReviewTriggerManual, Status: domain.ReviewRunFailed},
				{PRURL: prURL, TargetSHA: "sha1", Harness: harness, TriggerSource: domain.ReviewTriggerManual, Status: domain.ReviewRunFailed},
				{PRURL: prURL, TargetSHA: "sha1", Harness: harness, TriggerSource: domain.ReviewTriggerManual, Status: domain.ReviewRunFailed},
			},
			want: false,
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := autoReviewHeadBlocked(tt.runs, prURL, "sha1", harness); got != tt.want {
				t.Fatalf("autoReviewHeadBlocked() = %v, want %v", got, tt.want)
			}
		})
	}
}

func TestAutoTriggerSkipsCappedFailedHeadButRunsOtherEligiblePRs(t *testing.T) {
	pr1 := "https://github.com/o/r/pull/1"
	pr2 := "https://github.com/o/r/pull/2"
	store := &fakeStore{
		review: &domain.Review{ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode},
		runs: []domain.ReviewRun{
			{ID: "run-failed-1", ReviewID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode, TriggerSource: domain.ReviewTriggerAuto, PRURL: pr1, TargetSHA: "sha1", Status: domain.ReviewRunFailed},
			{ID: "run-failed-2", ReviewID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode, TriggerSource: domain.ReviewTriggerAuto, PRURL: pr1, TargetSHA: "sha1", Status: domain.ReviewRunFailed},
			{ID: "run-failed-3", ReviewID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode, TriggerSource: domain.ReviewTriggerAuto, PRURL: pr1, TargetSHA: "sha1", Status: domain.ReviewRunFailed},
		},
	}
	launcher := &fakeLauncher{handle: "review-mer-1"}
	prs := fakePRs{prs: []domain.PullRequest{
		{URL: pr1, Number: 1, HeadSHA: "sha1"},
		{URL: pr2, Number: 2, HeadSHA: "sha2"},
	}}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prs, fakeProjects{}, launcher)

	res, err := triggerWithSource(context.Background(), eng, "mer-1", domain.ReviewerClaudeCode, domain.AgentConfig{}, domain.ReviewTriggerAuto)
	if err != nil {
		t.Fatalf("TriggerWithSource: %v", err)
	}
	if !res.Created || len(res.CreatedRuns) != 1 || res.CreatedRuns[0].PRURL != pr2 {
		t.Fatalf("auto-review did not skip only the capped head: result=%+v", res)
	}
	if len(store.runs) != 4 {
		t.Fatalf("runs=%+v, want only one new run for the uncapped head", store.runs)
	}
}

func TestAutoTriggerDoesNotAppendPRToLiveRunningReviewer(t *testing.T) {
	for _, tt := range []struct {
		name  string
		draft bool
		head  string
	}{
		{name: "ready", head: "sha1"},
		{name: "draft current head", draft: true, head: "sha1"},
		{name: "draft older head", draft: true, head: "new-sha"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			pr1 := "https://github.com/o/r/pull/1"
			pr2 := "https://github.com/o/r/pull/2"
			store := &fakeStore{
				review: &domain.Review{ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode, ReviewerHandleID: "review-mer-1"},
				runs: []domain.ReviewRun{{
					ID: "run-1", ReviewID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode,
					PRURL: pr1, TargetSHA: "sha1", Status: domain.ReviewRunRunning,
				}},
			}
			launcher := &fakeLauncher{alive: true, handle: "review-mer-1"}
			prs := fakePRs{prs: []domain.PullRequest{
				{URL: pr1, Number: 1, HeadSHA: tt.head, Draft: tt.draft},
				{URL: pr2, Number: 2, HeadSHA: "sha2"},
			}}
			eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prs, fakeProjects{}, launcher)

			res, err := triggerWithSource(context.Background(), eng, "mer-1", domain.ReviewerClaudeCode, domain.AgentConfig{}, domain.ReviewTriggerAuto)
			if err != nil {
				t.Fatalf("TriggerWithSource: %v", err)
			}
			if res.Created || len(store.runs) != 1 || store.runs[0].Status != domain.ReviewRunRunning {
				t.Fatalf("live running reviewer accepted another PR or lost its run: result=%+v runs=%+v", res, store.runs)
			}
			if !launcher.aliveChecked || launcher.spawned || launcher.notified {
				t.Fatalf("auto trigger should only check liveness: %+v", launcher)
			}
		})
	}
}

func TestAutoTriggerSkipsDraftsInMixedBatch(t *testing.T) {
	store := &fakeStore{}
	launcher := &fakeLauncher{handle: "review-mer-1"}
	prs := fakePRs{prs: []domain.PullRequest{
		{URL: "https://github.com/o/r/pull/1", Number: 1, HeadSHA: "draft-sha", Draft: true},
		{URL: "https://github.com/o/r/pull/2", Number: 2, HeadSHA: "ready-sha"},
	}}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prs, fakeProjects{}, launcher)
	res, err := triggerWithSource(context.Background(), eng, "mer-1", "", domain.AgentConfig{}, domain.ReviewTriggerAuto)
	if err != nil || !res.Created || len(res.CreatedRuns) != 1 || len(store.runs) != 1 || res.CreatedRuns[0].PRURL != prs.prs[1].URL {
		t.Fatalf("mixed batch = %+v runs=%+v error=%v", res, store.runs, err)
	}
	if launcher.spawnCount != 1 || len(launcher.gotSpec.ReviewQueue) != 1 || launcher.gotSpec.ReviewQueue[0].PRURL != prs.prs[1].URL {
		t.Fatalf("reviewer received draft work: %+v", launcher)
	}
}

func TestAutoTriggerRevalidatesDraftBeforeRunCreation(t *testing.T) {
	for _, tt := range []struct {
		name    string
		status  domain.ReviewRunStatus
		verdict domain.ReviewVerdict
		harness domain.ReviewerHarness
		config  domain.AgentConfig
	}{
		{name: "unreviewed"},
		{name: "retryable failure", status: domain.ReviewRunFailed},
		{name: "approved with changed config", status: domain.ReviewRunCompleted, verdict: domain.VerdictApproved, config: domain.AgentConfig{Model: "other-model"}},
		{name: "changes requested with changed config", status: domain.ReviewRunCompleted, verdict: domain.VerdictChangesRequested, config: domain.AgentConfig{Model: "other-model"}},
		{name: "different reviewer", status: domain.ReviewRunCompleted, verdict: domain.VerdictApproved, harness: domain.ReviewerOpenCode},
	} {
		t.Run(tt.name, func(t *testing.T) {
			store := &fakeStore{}
			if tt.status != "" {
				store.runs = []domain.ReviewRun{{ID: "previous", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode,
					PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha1", Status: tt.status, Verdict: tt.verdict, TriggerSource: domain.ReviewTriggerAuto}}
			}
			launcher := &fakeLauncher{handle: "review-mer-1"}
			prs := prAt("sha1")
			eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prs, fakeProjects{}, launcher)
			// The coordinator may have seen ready; the engine must use the latest stored fact.
			prs.prs[0].Draft = true
			before := len(store.runs)
			res, err := triggerWithSource(context.Background(), eng, "mer-1", tt.harness, tt.config, domain.ReviewTriggerAuto)
			if err != nil || res.Created || len(res.CreatedRuns) != 0 || len(store.runs) != before || launcher.spawned || launcher.notified {
				t.Fatalf("draft created automatic work: result=%+v runs=%+v launcher=%+v error=%v", res, store.runs, launcher, err)
			}
		})
	}
}

func TestAutoTriggerDraftReadinessAndConcurrentDeduplication(t *testing.T) {
	store := &fakeStore{}
	launcher := &fakeLauncher{handle: "review-mer-1", alive: true}
	prs := prAt("sha1")
	prs.prs[0].Draft = true
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prs, fakeProjects{}, launcher)
	for _, sha := range []string{"sha1", "sha2"} {
		prs.prs[0].HeadSHA = sha
		res, err := triggerWithSource(context.Background(), eng, "mer-1", "", domain.AgentConfig{}, domain.ReviewTriggerAuto)
		if err != nil || res.Created || len(store.runs) != 0 || launcher.spawned || launcher.notified {
			t.Fatalf("draft push created work: result=%+v runs=%+v error=%v", res, store.runs, err)
		}
	}
	prs.prs[0].Draft = false
	const n = 8
	var wg sync.WaitGroup
	results, errs := make([]TriggerResult, n), make([]error, n)
	for i := range results {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			results[i], errs[i] = triggerWithSource(context.Background(), eng, "mer-1", "", domain.AgentConfig{}, domain.ReviewTriggerAuto)
		}(i)
	}
	wg.Wait()
	created := 0
	for i, res := range results {
		if errs[i] != nil {
			t.Fatal(errs[i])
		}
		if res.Created {
			created++
		}
	}
	if created != 1 || len(store.runs) != 1 || launcher.spawnCount != 1 || store.runs[0].TargetSHA != "sha2" {
		t.Fatalf("same-SHA readiness duplicated work: created=%d runs=%+v launcher=%+v", created, store.runs, launcher)
	}
	store.runs[0].Status, store.runs[0].Verdict = domain.ReviewRunCompleted, domain.VerdictApproved
	prs.prs[0].Draft = true
	for _, sha := range []string{"sha2", "sha3"} {
		prs.prs[0].HeadSHA = sha
		res, err := triggerWithSource(context.Background(), eng, "mer-1", "", domain.AgentConfig{}, domain.ReviewTriggerAuto)
		if err != nil || res.Created || len(store.runs) != 1 || launcher.spawnCount != 1 || launcher.notified {
			t.Fatalf("return to draft created work: result=%+v runs=%+v error=%v", res, store.runs, err)
		}
	}
}

func TestAutoTriggerReconcilesDeadDraftWithoutReplacement(t *testing.T) {
	for _, sha := range []string{"sha1", "new-sha"} {
		t.Run(sha, func(t *testing.T) {
			store := &fakeStore{
				review: &domain.Review{ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode, ReviewerHandleID: "review-mer-1"},
				runs: []domain.ReviewRun{{ID: "run-1", ReviewID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode,
					PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha1", Status: domain.ReviewRunRunning}},
			}
			launcher := &fakeLauncher{alive: false, handle: "review-mer-1"}
			prs := prAt(sha)
			prs.prs[0].Draft = true
			eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prs, fakeProjects{}, launcher)
			res, err := triggerWithSource(context.Background(), eng, "mer-1", "", domain.AgentConfig{}, domain.ReviewTriggerAuto)
			if err != nil || res.Created || len(store.runs) != 1 || store.runs[0].Status != domain.ReviewRunFailed || store.runs[0].FailureReason != domain.ReviewFailureProcessExited || store.runs[0].EndedAt == nil {
				t.Fatalf("dead draft review was not reconciled: result=%+v runs=%+v error=%v", res, store.runs, err)
			}
			if !launcher.aliveChecked || launcher.spawned || launcher.notified {
				t.Fatalf("dead draft review launched replacement: %+v", launcher)
			}
		})
	}
}

func TestExplicitDraftReviewAndRerunRemainAvailable(t *testing.T) {
	for _, source := range []domain.ReviewTriggerSource{domain.ReviewTriggerManual, domain.ReviewTriggerAgent} {
		t.Run(string(source), func(t *testing.T) {
			store := &fakeStore{}
			launcher := &fakeLauncher{handle: "review-mer-1", alive: true}
			prs := prAt("sha1")
			prs.prs[0].Draft = true
			eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prs, fakeProjects{}, launcher)
			opts := TriggerOptions{Source: source}
			res, err := eng.TriggerWithOptions(context.Background(), "mer-1", opts)
			if err != nil || !res.Created || len(store.runs) != 1 {
				t.Fatalf("explicit draft review = %+v runs=%+v error=%v", res, store.runs, err)
			}
			again, err := eng.TriggerWithOptions(context.Background(), "mer-1", opts)
			if err != nil || again.Created || len(store.runs) != 1 {
				t.Fatalf("same-head draft duplicated: %+v error=%v", again, err)
			}
			store.runs[0].Status, store.runs[0].Verdict = domain.ReviewRunCompleted, domain.VerdictApproved
			opts.Rerun = true
			res, err = eng.TriggerWithOptions(context.Background(), "mer-1", opts)
			if err != nil || !res.Created || len(store.runs) != 2 {
				t.Fatalf("explicit draft rerun = %+v runs=%+v error=%v", res, store.runs, err)
			}
		})
	}
}

func TestAutoTriggerReconcilesDeadReviewerBeforeRunningGate(t *testing.T) {
	pr1 := "https://github.com/o/r/pull/1"
	pr2 := "https://github.com/o/r/pull/2"
	store := &fakeStore{
		review: &domain.Review{ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode, ReviewerHandleID: "review-mer-1"},
		runs: []domain.ReviewRun{{
			ID: "run-1", ReviewID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode,
			PRURL: pr1, TargetSHA: "sha1", Status: domain.ReviewRunRunning,
		}},
	}
	launcher := &fakeLauncher{alive: false, handle: "review-mer-1"}
	prs := fakePRs{prs: []domain.PullRequest{
		{URL: pr1, Number: 1, HeadSHA: "sha1"},
		{URL: pr2, Number: 2, HeadSHA: "sha2"},
	}}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prs, fakeProjects{}, launcher)

	res, err := triggerWithSource(context.Background(), eng, "mer-1", domain.ReviewerClaudeCode, domain.AgentConfig{}, domain.ReviewTriggerAuto)
	if err != nil {
		t.Fatalf("TriggerWithSource: %v", err)
	}
	// The dead reviewer's pass failed (process_exited), which auto review
	// retries, so both PR heads go to the fresh reviewer.
	if !res.Created || len(res.CreatedRuns) != 2 || res.CreatedRuns[0].PRURL != pr1 || res.CreatedRuns[1].PRURL != pr2 {
		t.Fatalf("dead reviewer did not release pending PRs: result=%+v", res)
	}
	if store.runs[0].Status != domain.ReviewRunFailed || store.runs[0].FailureReason != domain.ReviewFailureProcessExited || len(store.runs) != 3 {
		t.Fatalf("stale run was not reconciled before retry: %+v", store.runs)
	}
	if !launcher.aliveChecked || !launcher.spawned || launcher.notified {
		t.Fatalf("pending PR should launch a fresh reviewer: %+v", launcher)
	}
}

func TestAutoTriggerRevalidatesSessionPolicyUnderLock(t *testing.T) {
	tests := []struct {
		name       string
		mutate     func(*domain.SessionRecord)
		wantReason string
	}{
		{name: "disabled", mutate: func(worker *domain.SessionRecord) { worker.AutoReviewEnabled = false }, wantReason: "disabled"},
		{name: "active", mutate: func(worker *domain.SessionRecord) { worker.Activity.State = domain.ActivityActive }, wantReason: "not_idle"},
		{name: "idle threshold reset", mutate: func(worker *domain.SessionRecord) { worker.Activity.LastActivityAt = time.Unix(-59, 0).UTC() }, wantReason: "idle_threshold_not_met"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			worker := liveWorker()
			tt.mutate(&worker)
			store := &fakeStore{}
			launcher := &fakeLauncher{handle: "review-mer-1"}
			eng := newEngineForTest(store, fakeSessions{rec: worker, ok: true}, prAt("sha1"), fakeProjects{}, launcher)

			result, err := triggerWithSource(context.Background(), eng, "mer-1", domain.ReviewerClaudeCode, domain.AgentConfig{}, domain.ReviewTriggerAuto)
			if err != nil {
				t.Fatalf("TriggerWithSource: %v", err)
			}
			if result.Created || result.SkipReason != tt.wantReason || len(store.runs) != 0 || launcher.spawned {
				t.Fatalf("result=%+v runs=%+v launcher=%+v", result, store.runs, launcher)
			}
		})
	}
}

func TestTriggerCreatesRunsForMultipleEligiblePRsWithOneReviewer(t *testing.T) {
	store := &fakeStore{}
	launcher := &fakeLauncher{handle: "review-mer-1"}
	prs := fakePRs{prs: []domain.PullRequest{
		{URL: "https://github.com/o/r/pull/1", Number: 1, HeadSHA: "sha1"},
		{URL: "https://github.com/o/r/pull/2", Number: 2, HeadSHA: "sha2"},
	}}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prs, fakeProjects{}, launcher)

	res, err := trigger(context.Background(), eng, "mer-1", "", domain.AgentConfig{})
	if err != nil {
		t.Fatalf("Trigger: %v", err)
	}
	if !res.Created || len(res.CreatedRuns) != 2 || len(store.runs) != 2 {
		t.Fatalf("created batch = %+v runs=%+v", res, store.runs)
	}
	if res.CreatedRuns[0].BatchID == "" || res.CreatedRuns[0].BatchID != res.CreatedRuns[1].BatchID {
		t.Fatalf("created runs should share one batch id: %+v", res.CreatedRuns)
	}
	if launcher.spawnCount != 1 || len(launcher.handles) != 0 {
		t.Fatalf("expected one spawn and no extra notify, launcher=%+v", launcher)
	}
	if len(launcher.specs) != 1 {
		t.Fatalf("launch specs = %d, want 1: %+v", len(launcher.specs), launcher.specs)
	}
	spec := launcher.specs[0]
	if spec.BatchID != res.CreatedRuns[0].BatchID {
		t.Fatalf("launch spec batch id %q != created batch %q", spec.BatchID, res.CreatedRuns[0].BatchID)
	}
	if spec.ReviewIndex != 0 || len(spec.ReviewQueue) != 2 {
		t.Fatalf("spec queue context = index %d queue %+v", spec.ReviewIndex, spec.ReviewQueue)
	}
	if spec.ReviewQueue[0].PRURL != "https://github.com/o/r/pull/1" || spec.ReviewQueue[1].PRURL != "https://github.com/o/r/pull/2" {
		t.Fatalf("spec queue URLs = %+v", spec.ReviewQueue)
	}
	if store.review == nil || store.review.ReviewerHandleID != "review-mer-1" || store.review.PRURL != "" {
		t.Fatalf("review row = %+v, want shared handle and no behavioral pr_url", store.review)
	}
}

func TestTriggerAllowsTwoPRsWithSameHeadSHA(t *testing.T) {
	store := &fakeStore{}
	launcher := &fakeLauncher{handle: "review-mer-1"}
	prs := fakePRs{prs: []domain.PullRequest{
		{URL: "https://github.com/o/r/pull/1", Number: 1, HeadSHA: "same"},
		{URL: "https://github.com/o/r/pull/2", Number: 2, HeadSHA: "same"},
	}}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prs, fakeProjects{}, launcher)

	res, err := trigger(context.Background(), eng, "mer-1", "", domain.AgentConfig{})
	if err != nil {
		t.Fatalf("Trigger: %v", err)
	}
	if len(res.CreatedRuns) != 2 {
		t.Fatalf("created runs = %d, want 2: %+v", len(res.CreatedRuns), res.CreatedRuns)
	}
	if store.runs[0].PRURL == store.runs[1].PRURL || store.runs[0].TargetSHA != store.runs[1].TargetSHA {
		t.Fatalf("runs should differ by PR only: %+v", store.runs)
	}
}

func TestTriggerRerunsApprovedAndReusesRunningCurrentHead(t *testing.T) {
	store := &fakeStore{
		review: &domain.Review{ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode, ReviewerHandleID: "review-mer-1", AgentSessionID: "native-reviewer-1"},
		runs: []domain.ReviewRun{
			{ID: "approved", ReviewID: "rev-1", SessionID: "mer-1", PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha1", Status: domain.ReviewRunCompleted, Verdict: domain.VerdictApproved, CreatedAt: time.Unix(1, 0)},
			{ID: "running", ReviewID: "rev-1", SessionID: "mer-1", PRURL: "https://github.com/o/r/pull/2", TargetSHA: "sha2", Status: domain.ReviewRunRunning, CreatedAt: time.Unix(2, 0)},
		},
	}
	launcher := &fakeLauncher{alive: true}
	prs := fakePRs{prs: []domain.PullRequest{
		{URL: "https://github.com/o/r/pull/1", Number: 1, HeadSHA: "sha1"},
		{URL: "https://github.com/o/r/pull/2", Number: 2, HeadSHA: "sha2"},
	}}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prs, fakeProjects{}, launcher)

	res, err := trigger(context.Background(), eng, "mer-1", "", domain.AgentConfig{})
	if err != nil {
		t.Fatalf("Trigger: %v", err)
	}
	if res.Created || len(res.CreatedRuns) != 0 {
		t.Fatalf("expected no rerun for the approved PR: res=%+v", res)
	}
	if launcher.notified || launcher.spawned {
		t.Fatalf("reviewer should not receive the approved PR rerun: %+v", launcher)
	}
	if launcher.preflighted {
		t.Fatal("expected preflight not to run")
	}
	if len(res.Reviews) != 2 || res.Reviews[0].Status != ReviewStateUpToDate || res.Reviews[1].Status != ReviewStateRunning {
		t.Fatalf("review states = %+v", res.Reviews)
	}
}

func TestTriggerRerunsChangesRequestedCurrentHead(t *testing.T) {
	store := &fakeStore{
		review: &domain.Review{ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode, ReviewerHandleID: "review-mer-1", AgentSessionID: "native-reviewer-1"},
		runs: []domain.ReviewRun{{
			ID: "changes", ReviewID: "rev-1", SessionID: "mer-1", PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha1",
			Status: domain.ReviewRunCompleted, Verdict: domain.VerdictChangesRequested, CreatedAt: time.Unix(1, 0),
		}},
	}
	launcher := &fakeLauncher{alive: true, handle: "review-mer-1"}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	res, err := trigger(context.Background(), eng, "mer-1", "", domain.AgentConfig{})
	if err != nil {
		t.Fatalf("Trigger: %v", err)
	}
	if !res.Created || len(res.CreatedRuns) != 1 || !launcher.notified || launcher.spawned {
		t.Fatalf("expected changes_requested current head to rerun on same reviewer: res=%+v launcher=%+v", res, launcher)
	}
	if res.CreatedRuns[0].Harness != domain.ReviewerClaudeCode || res.CreatedRuns[0].TargetSHA != "sha1" {
		t.Fatalf("created run = %+v, want same-harness retry for sha1", res.CreatedRuns[0])
	}
}

func TestTriggerUsesConfiguredReviewerHarness(t *testing.T) {
	store := &fakeStore{}
	projects := fakeProjects{cfg: domain.ProjectConfig{Reviewers: []domain.ReviewerConfig{{Harness: domain.ReviewerHarness("greptile")}}}}
	launcher := &fakeLauncher{handle: "review-mer-1"}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), projects, launcher)

	res, err := trigger(context.Background(), eng, "mer-1", "", domain.AgentConfig{})
	if err != nil {
		t.Fatalf("Trigger: %v", err)
	}
	if res.Run.Harness != domain.ReviewerHarness("greptile") || launcher.gotSpec.Harness != domain.ReviewerHarness("greptile") {
		t.Fatalf("harness not used: run=%+v spec=%+v", res.Run, launcher.gotSpec)
	}
}

func TestTriggerUsesSessionReviewerHarnessBeforeProjectDefault(t *testing.T) {
	store := &fakeStore{}
	projects := fakeProjects{cfg: domain.ProjectConfig{Reviewers: []domain.ReviewerConfig{{Harness: domain.ReviewerCodex}}}}
	launcher := &fakeLauncher{handle: "review-mer-1"}
	worker := liveWorker()
	worker.ReviewerHarness = domain.ReviewerOpenCode
	eng := newEngineForTest(store, fakeSessions{rec: worker, ok: true}, prAt("sha1"), projects, launcher)

	res, err := trigger(context.Background(), eng, "mer-1", "", domain.AgentConfig{})
	if err != nil {
		t.Fatalf("Trigger: %v", err)
	}
	if res.Run.Harness != domain.ReviewerOpenCode || launcher.gotSpec.Harness != domain.ReviewerOpenCode {
		t.Fatalf("session harness not used: run=%+v spec=%+v", res.Run, launcher.gotSpec)
	}
}

func TestTriggerRejectsBadWorkerState(t *testing.T) {
	t.Run("unknown worker", func(t *testing.T) {
		eng := newEngineForTest(&fakeStore{}, fakeSessions{ok: false}, prAt("sha1"), fakeProjects{}, &fakeLauncher{})
		if _, err := trigger(context.Background(), eng, "mer-1", "", domain.AgentConfig{}); !errors.Is(err, ErrNotFound) {
			t.Fatalf("err = %v, want ErrNotFound", err)
		}
	})
	t.Run("no pr", func(t *testing.T) {
		eng := newEngineForTest(&fakeStore{}, fakeSessions{rec: liveWorker(), ok: true}, fakePRs{}, fakeProjects{}, &fakeLauncher{})
		if _, err := trigger(context.Background(), eng, "mer-1", "", domain.AgentConfig{}); !errors.Is(err, ErrInvalid) {
			t.Fatalf("err = %v, want ErrInvalid", err)
		}
	})
}

func TestListReturnsHandleAndRuns(t *testing.T) {
	store := &fakeStore{
		review: &domain.Review{ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode, ReviewerHandleID: "review-mer-1", ReviewerActivityState: domain.ActivityIdle},
		runs:   []domain.ReviewRun{{ID: "run-1", SessionID: "mer-1", PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha1"}},
	}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, &fakeLauncher{})
	got, err := eng.List(context.Background(), "mer-1")
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	if got.ReviewerHandleID != "review-mer-1" || got.ReviewerHarness != domain.ReviewerClaudeCode || got.ReviewerActivityState != domain.ActivityIdle || len(got.Runs) != 1 {
		t.Fatalf("list = %+v", got)
	}
}

func TestListMarksRunningReviewFailedWhenReviewerExited(t *testing.T) {
	store := &fakeStore{
		review: &domain.Review{ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerAider, ReviewerHandleID: "review-mer-1", ReviewerActivityState: domain.ActivityActive},
		runs: []domain.ReviewRun{{
			ID: "run-1", ReviewID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerAider,
			PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha1", Status: domain.ReviewRunRunning,
		}},
	}
	launcher := &fakeLauncher{alive: false}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	got, err := eng.List(context.Background(), "mer-1")
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	if !launcher.aliveChecked {
		t.Fatal("expected reviewer liveness probe")
	}
	if got.ReviewerActivityState != domain.ActivityExited {
		t.Fatalf("activity = %q, want exited", got.ReviewerActivityState)
	}
	if len(got.Runs) != 1 || got.Runs[0].Status != domain.ReviewRunFailed || got.Runs[0].FailureReason != domain.ReviewFailureProcessExited {
		t.Fatalf("runs = %+v, want failed reviewer-exit result", got.Runs)
	}
}

func TestListDoesNotTreatReviewerProbeFailureAsExit(t *testing.T) {
	store := &fakeStore{
		review: &domain.Review{ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerAider, ReviewerHandleID: "review-mer-1", ReviewerActivityState: domain.ActivityActive},
		runs: []domain.ReviewRun{{
			ID: "run-1", ReviewID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerAider,
			PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha1", Status: domain.ReviewRunRunning,
		}},
	}
	launcher := &fakeLauncher{aliveErr: errors.New("runtime probe unavailable")}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	got, err := eng.List(context.Background(), "mer-1")
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	if got.ReviewerActivityState != domain.ActivityActive || len(got.Runs) != 1 || got.Runs[0].Status != domain.ReviewRunRunning {
		t.Fatalf("list = %+v, want unchanged active review", got)
	}
}

func TestListReturnsActiveOneShotOverrideHandle(t *testing.T) {
	store := &fakeStore{
		review: &domain.Review{ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerOpenCode, ReviewerHandleID: "opencode-pane"},
		runs: []domain.ReviewRun{{
			ID:        "run-1",
			ReviewID:  "rev-1",
			SessionID: "mer-1",
			Harness:   domain.ReviewerOpenCode,
			PRURL:     "https://github.com/o/r/pull/1",
			TargetSHA: "sha1",
			Status:    domain.ReviewRunRunning,
		}},
	}
	worker := liveWorker()
	worker.ReviewerHarness = domain.ReviewerCodex
	eng := newEngineForTest(store, fakeSessions{rec: worker, ok: true}, prAt("sha1"), fakeProjects{}, &fakeLauncher{alive: true})

	got, err := eng.List(context.Background(), "mer-1")
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	if got.ReviewerHandleID != "opencode-pane" || got.ReviewerHarness != domain.ReviewerOpenCode {
		t.Fatalf("list = %+v, want active opencode override handle", got)
	}
}

func TestTriggerPreflightFailureRecordsFailedRun(t *testing.T) {
	store := &fakeStore{}
	launcher := &fakeLauncher{preflightErr: fmt.Errorf("codex: %w", ports.ErrAgentBinaryNotFound)}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	_, err := trigger(context.Background(), eng, "mer-1", "", domain.AgentConfig{})
	if err == nil {
		t.Fatal("expected error from preflight, got nil")
	}
	if !errors.Is(err, ports.ErrAgentBinaryNotFound) {
		t.Fatalf("err = %v, want wrapped ErrAgentBinaryNotFound", err)
	}
	if !launcher.preflighted {
		t.Fatal("expected Preflight to be called")
	}
	if launcher.spawned {
		t.Fatal("expected no spawn attempt when preflight fails")
	}
	if len(store.runs) != 1 {
		t.Fatalf("expected 1 review run (failed), got %d", len(store.runs))
	}
	run := store.runs[0]
	if run.Status != domain.ReviewRunFailed || run.Verdict != domain.VerdictNone {
		t.Fatalf("run = %+v, want failed with no verdict", run)
	}
	if run.FailureReason != domain.ReviewFailurePreflightFailed || run.Body != "" {
		t.Fatalf("run = %+v, want preflight_failed with no review body", run)
	}
}

func TestTriggerProceedsNormallyAfterSuccessfulPreflight(t *testing.T) {
	store := &fakeStore{}
	launcher := &fakeLauncher{handle: "review-mer-1"}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, launcher)

	res, err := trigger(context.Background(), eng, "mer-1", "", domain.AgentConfig{})
	if err != nil {
		t.Fatalf("Trigger: %v", err)
	}
	if !launcher.preflighted {
		t.Fatal("expected Preflight to be called")
	}
	if !res.Created || res.ReviewerHandleID != "review-mer-1" {
		t.Fatalf("result = %+v", res)
	}
	if !launcher.spawned {
		t.Fatal("expected spawn after successful preflight")
	}
	if len(store.runs) != 1 {
		t.Fatalf("expected 1 review run, got %d", len(store.runs))
	}
}

func TestChatConfigReplacementStopsOldFenceAndStartsFreshProvider(t *testing.T) {
	for _, fail := range []bool{false, true} {
		t.Run(fmt.Sprint("launchFailure=", fail), func(t *testing.T) {
			old := domain.Review{ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerCodex, ReviewerHandleID: "review-chat:rev-1", InterfaceMode: domain.ReviewerInterfaceChat, ProviderConversationID: "old-thread", AgentSessionID: "old-thread", ControllerGeneration: "old-generation"}
			store := &fakeStore{review: &old, reviews: map[domain.ReviewerHarness]domain.Review{domain.ReviewerCodex: old}, runs: []domain.ReviewRun{{ID: "run-1", ReviewID: old.ID, SessionID: "mer-1", Harness: domain.ReviewerCodex, PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha1", Status: domain.ReviewRunRunning}}}
			launcher := &fakeLauncher{interfaceMode: domain.ReviewerInterfaceChat, alive: true, handle: "review-chat:rev-1"}
			launcher.onSpawn = func(spec LaunchSpec) {
				if !launcher.destroyed {
					t.Fatal("old Chat still alive during configuration replacement")
				}
				if spec.ProviderConversationID != "" || spec.AgentSessionID != "" {
					t.Fatalf("config replacement resumed old provider: %+v", spec)
				}
				if spec.AgentConfig.Model != "model-B" || spec.AgentConfig.Effort != "high" {
					t.Fatalf("replacement config: %+v", spec.AgentConfig)
				}
			}
			if fail {
				launcher.spawnErr = errors.New("new model unavailable")
			}
			worker := liveWorker()
			worker.ReviewerHarness = domain.ReviewerCodex
			worker.ReviewerConfig = domain.AgentConfig{Model: "model-A"}
			eng := newEngineForTest(store, fakeSessions{rec: worker, ok: true}, prAt("sha1"), fakeProjects{}, launcher)
			_, err := triggerWithSourceAndMode(context.Background(), eng, worker.ID, domain.ReviewerCodex, domain.AgentConfig{Model: "model-B", Effort: "high"}, domain.ReviewTriggerManual, domain.ReviewerInterfaceChat)
			if fail {
				if err == nil {
					t.Fatal("expected failed replacement")
				}
				if store.runs[0].Status != domain.ReviewRunFailed || store.review.ControllerGeneration != "" || store.review.ReviewerActivityState != domain.ActivityExited || store.review.ProviderConversationID != "old-thread" {
					t.Fatalf("failed replacement lost truthful saved surface: review=%+v runs=%+v", store.review, store.runs)
				}
			} else if err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestExplicitRerunStartsFreshPassAndReusesAnActivePass(t *testing.T) {
	store := &fakeStore{
		review: &domain.Review{ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode, ReviewerHandleID: "review-mer-1", AgentSessionID: "native-reviewer-1"},
		runs:   []domain.ReviewRun{{ID: "approved", ReviewID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerClaudeCode, PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha1", Status: domain.ReviewRunCompleted, Verdict: domain.VerdictApproved}},
	}
	launcher := &fakeLauncher{alive: true, handle: "review-mer-1"}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"), fakeProjects{}, launcher)
	opts := TriggerOptions{Rerun: true}
	res, err := eng.TriggerWithOptions(context.Background(), "mer-1", opts)
	if err != nil || !res.Created || res.Run.ID == "approved" || len(store.runs) != 2 || !launcher.notified {
		t.Fatalf("rerun = %+v runs=%+v launcher=%+v error=%v", res, store.runs, launcher, err)
	}
	if store.runs[0].Status != domain.ReviewRunCompleted || store.runs[0].Verdict != domain.VerdictApproved {
		t.Fatal("previous verdict changed")
	}
	launcher.notified = false
	again, err := eng.TriggerWithOptions(context.Background(), "mer-1", opts)
	if err != nil || again.Created || len(store.runs) != 2 || launcher.notified {
		t.Fatalf("active rerun duplicated: %+v %v", again, err)
	}
	if _, err := eng.TriggerWithOptions(context.Background(), "mer-1", TriggerOptions{Source: domain.ReviewTriggerAuto, Rerun: true}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("automatic rerun error = %v", err)
	}
}

func (f *fakeStore) ArchiveReviewsBySession(_ context.Context, id domain.SessionID, now time.Time) error {
	for harness, review := range f.reviews {
		if review.SessionID == id {
			review.IsArchived = true
			review.ReviewerHandleID = ""
			review.ControllerGeneration = ""
			review.ReviewerLaunchID = ""
			review.ReviewerActivityState = domain.ActivityExited
			review.UpdatedAt = now
			f.reviews[harness] = review
		}
	}
	if f.review != nil && f.review.SessionID == id {
		f.review.IsArchived = true
		f.review.ReviewerHandleID = ""
		f.review.ControllerGeneration = ""
		f.review.ReviewerLaunchID = ""
		f.review.ReviewerActivityState = domain.ActivityExited
	}
	return nil
}

func TestArchiveReviewerHidesSurfaceAndPreservesHistoryUntilNewReview(t *testing.T) {
	for _, mode := range []domain.ReviewerInterfaceMode{domain.ReviewerInterfaceChat, domain.ReviewerInterfaceTUI} {
		t.Run(string(mode), func(t *testing.T) {
			ctx := context.Background()
			store := newSQLiteReviewStore(t)
			worker := liveWorker()
			worker.ReviewerHarness = domain.ReviewerCodex
			seedReviewWorker(t, store, worker)
			now := time.Now().UTC()
			review := domain.Review{ID: "archive-review", SessionID: worker.ID, ProjectID: worker.ProjectID, Harness: domain.ReviewerCodex,
				InterfaceMode: mode, ReviewerHandleID: "reviewer-pane", CreatedAt: now, UpdatedAt: now}
			if err := store.UpsertReview(ctx, review); err != nil {
				t.Fatal(err)
			}
			if mode == domain.ReviewerInterfaceChat {
				conversation, err := store.CreateReviewConversation(ctx, "archive-conversation", review.ID, worker.ProjectID, worker.ID, now)
				if err != nil {
					t.Fatal(err)
				}
				if claimed, err := store.ClaimReviewChatController(ctx, review.ID, "provider-1", "generation-1", now); err != nil || !claimed {
					t.Fatalf("claim: %v %v", claimed, err)
				}
				if created, err := store.AppendReviewUserMessage(ctx, conversation.ID, worker.ID, review.ID, "generation-1", domain.ConversationMessage{ID: "archive-message", Text: "Keep this history", Origin: domain.MessageOriginHuman}, "archive-turn", now); err != nil || !created {
					t.Fatalf("message: %v %v", created, err)
				}
				if err := store.BindTurnToProvider(ctx, "archive-turn", "provider-turn", now); err != nil {
					t.Fatal(err)
				}
				if err := store.UpsertActivity(ctx, conversation.ID, "provider-turn", domain.ConversationActivity{ID: "approval", Kind: domain.ActivityKindApproval, Status: domain.ActivityStatusPending, RequestID: "approval-1"}, now); err != nil {
					t.Fatal(err)
				}
			}
			complete := domain.ReviewRun{ID: "complete", ReviewID: review.ID, SessionID: worker.ID, Harness: review.Harness, PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha1", Status: domain.ReviewRunCompleted, Verdict: domain.VerdictApproved, Body: "Saved verdict", CreatedAt: now}
			running := complete
			running.ID = "running"
			running.TargetSHA = "sha2"
			running.Status = domain.ReviewRunRunning
			running.Verdict = domain.VerdictNone
			running.Body = ""
			for _, run := range []domain.ReviewRun{complete, running} {
				if err := store.InsertReviewRun(ctx, run); err != nil {
					t.Fatal(err)
				}
			}
			launcher := &fakeLauncher{interfaceMode: mode, handle: "new-reviewer"}
			engine := newEngineForTest(store, fakeSessions{rec: worker, ok: true}, prAt("sha3"), fakeProjects{}, launcher)
			if err := engine.ArchiveReviewer(ctx, worker.ID); err != nil {
				t.Fatal(err)
			}
			saved, _, err := store.GetReviewByID(ctx, review.ID)
			if err != nil || !saved.IsArchived || saved.ControllerGeneration != "" || saved.ReviewerHandleID != "" {
				t.Fatalf("archived row: %+v, %v", saved, err)
			}
			list, err := engine.List(ctx, worker.ID)
			if err != nil || list.ReviewerSurface.ReviewID != "" || list.ReviewerHandleID != "" || len(list.Runs) != 2 {
				t.Fatalf("archived list: %+v, %v", list, err)
			}
			preserved, _, _ := store.GetReviewRun(ctx, complete.ID)
			cancelled, _, _ := store.GetReviewRun(ctx, running.ID)
			if preserved.Body != complete.Body || preserved.Verdict != complete.Verdict || preserved.Status != complete.Status || cancelled.Status != domain.ReviewRunCancelled {
				t.Fatalf("saved results: %+v %+v", preserved, cancelled)
			}
			if mode == domain.ReviewerInterfaceChat {
				snapshot, err := store.LoadConversationSnapshot(ctx, "archive-conversation")
				if err != nil || len(snapshot.Messages) != 1 || snapshot.Messages[0].Text != "Keep this history" || snapshot.Turns[0].State != domain.TurnStateFailed || snapshot.Activities[0].Status != domain.ActivityStatusFailed {
					t.Fatalf("saved conversation: %+v, %v", snapshot, err)
				}
				if claimed, err := store.ClaimReviewChatController(ctx, review.ID, "provider-1", "late-generation", now); err != nil || claimed {
					t.Fatalf("archived controller claimed: %v %v", claimed, err)
				}
			}
			// Simulate recovery with a fresh engine; archived reviewers must stay closed.
			nextLauncher := &fakeLauncher{interfaceMode: mode, handle: "new-reviewer"}
			if mode == domain.ReviewerInterfaceChat {
				nextLauncher.onSpawn = func(LaunchSpec) {
					if claimed, err := store.ClaimReviewChatController(ctx, review.ID, "provider-1", "new-generation", now); err != nil || !claimed {
						t.Fatalf("new review could not claim controller: %v %v", claimed, err)
					}
				}
			}
			next := newEngineForTest(store, fakeSessions{rec: worker, ok: true}, prAt("sha3"), fakeProjects{}, nextLauncher)
			if err := next.RecoverChatReviewers(ctx); err != nil {
				t.Fatal(err)
			}
			if _, err := next.RestoreReviewer(ctx, worker.ID); err != nil {
				t.Fatal(err)
			}
			if nextLauncher.spawned || nextLauncher.restored {
				t.Fatal("archived reviewer resurrected during recovery")
			}
			result, err := trigger(ctx, next, worker.ID, review.Harness, domain.AgentConfig{})
			if err != nil || !result.Created || result.ReviewerSurface.ReviewID != review.ID {
				t.Fatalf("new review: %+v, %v", result, err)
			}
			reopened, _, err := store.GetReviewByID(ctx, review.ID)
			if err != nil || reopened.IsArchived {
				t.Fatalf("reopened row: %+v, %v", reopened, err)
			}
		})
	}
}

func TestTriggerAlreadyReviewedHeadKeepsReviewerArchived(t *testing.T) {
	for _, mode := range []domain.ReviewerInterfaceMode{domain.ReviewerInterfaceChat, domain.ReviewerInterfaceTUI} {
		t.Run(string(mode), func(t *testing.T) {
			ctx := context.Background()
			store := newSQLiteReviewStore(t)
			worker := liveWorker()
			worker.ReviewerHarness = domain.ReviewerCodex
			seedReviewWorker(t, store, worker)
			now := time.Now().UTC()
			review := domain.Review{ID: "archive-review", SessionID: worker.ID, ProjectID: worker.ProjectID,
				Harness: domain.ReviewerCodex, InterfaceMode: mode, ReviewerHandleID: "old-pane", CreatedAt: now, UpdatedAt: now}
			if err := store.UpsertReview(ctx, review); err != nil {
				t.Fatal(err)
			}
			run := domain.ReviewRun{ID: "approved", ReviewID: review.ID, SessionID: worker.ID, Harness: review.Harness,
				PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha1", Status: domain.ReviewRunCompleted,
				Verdict: domain.VerdictApproved, Body: "Saved verdict", CreatedAt: now}
			if err := store.InsertReviewRun(ctx, run); err != nil {
				t.Fatal(err)
			}
			launcher := &fakeLauncher{interfaceMode: mode, handle: "new-pane"}
			engine := newEngineForTest(store, fakeSessions{rec: worker, ok: true}, prAt("sha1"), fakeProjects{}, launcher)
			if err := engine.ArchiveReviewer(ctx, worker.ID); err != nil {
				t.Fatal(err)
			}
			result, err := trigger(ctx, engine, worker.ID, review.Harness, domain.AgentConfig{})
			if err != nil || result.Created || result.ReviewerSurface.ReviewID != "" || result.ReviewerHandleID != "" {
				t.Fatalf("no-op trigger reopened reviewer: %+v, %v", result, err)
			}
			if launcher.spawned || launcher.notified || len(result.Runs) != 1 || result.Runs[0].ID != run.ID {
				t.Fatalf("no-op launched work or changed history: launcher=%+v runs=%+v", launcher, result.Runs)
			}
			saved, _, err := store.GetReviewByID(ctx, review.ID)
			if err != nil || !saved.IsArchived || saved.ReviewerHandleID != "" || saved.ReviewerActivityState != domain.ActivityExited {
				t.Fatalf("archive flag lost: %+v, %v", saved, err)
			}
			list, err := engine.List(ctx, worker.ID)
			if err != nil || list.ReviewerSurface.ReviewID != "" || list.Runs[0].Body != run.Body {
				t.Fatalf("subsequent list reopened reviewer or lost verdict: %+v, %v", list, err)
			}
		})
	}
}

func TestFailedReviewLaunchKeepsArchivedReviewerHidden(t *testing.T) {
	for _, mode := range []domain.ReviewerInterfaceMode{domain.ReviewerInterfaceChat, domain.ReviewerInterfaceTUI} {
		t.Run(string(mode), func(t *testing.T) {
			ctx := context.Background()
			store := newSQLiteReviewStore(t)
			worker := liveWorker()
			worker.ReviewerHarness = domain.ReviewerCodex
			seedReviewWorker(t, store, worker)
			now := time.Now().UTC()
			old := domain.Review{ID: "rev-1", SessionID: worker.ID, ProjectID: worker.ProjectID, Harness: domain.ReviewerCodex,
				InterfaceMode: mode, IsArchived: true, ReviewerActivityState: domain.ActivityExited, CreatedAt: now, UpdatedAt: now}
			if err := store.UpsertReview(ctx, old); err != nil {
				t.Fatal(err)
			}
			launcher := &fakeLauncher{interfaceMode: mode, spawnErr: errors.New("launch failed")}
			if mode == domain.ReviewerInterfaceChat {
				launcher.onSpawn = func(LaunchSpec) {
					if claimed, err := store.ClaimReviewChatController(ctx, old.ID, "provider-1", "new-generation", now); err != nil || !claimed {
						t.Fatalf("launch could not claim controller: %v %v", claimed, err)
					}
				}
			}
			engine := newEngineForTest(store, fakeSessions{rec: worker, ok: true}, prAt("sha1"), fakeProjects{}, launcher)
			if _, err := trigger(ctx, engine, worker.ID, old.Harness, domain.AgentConfig{}); err == nil {
				t.Fatal("expected launch failure")
			}
			saved, _, err := store.GetReviewByID(ctx, old.ID)
			if err != nil || !saved.IsArchived || reviewerSurface(saved).ReviewID != "" || saved.ControllerGeneration != "" {
				t.Fatalf("failed trigger reopened archive: %+v, %v", saved, err)
			}
		})
	}
}

type ruleFileFunc func(ctx context.Context, repo, branch, path string) (string, error)

func (f ruleFileFunc) ReadDefaultBranchFile(ctx context.Context, repo, branch, path string, maxBytes int) (string, error) {
	if maxBytes != domain.MaxProjectRulesBytes {
		return "", fmt.Errorf("maxBytes = %d, want the project rules cap %d", maxBytes, domain.MaxProjectRulesBytes)
	}
	return f(ctx, repo, branch, path)
}

func TestTriggerDeliversReviewerRulesInEveryNewPass(t *testing.T) {
	ctx := context.Background()
	projectRoot := t.TempDir()
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	const fileRule = "Format color labels in lowercase."
	const inlineRule = "Use violet for the accent label."
	for _, mode := range []domain.ReviewerInterfaceMode{domain.ReviewerInterfaceChat, domain.ReviewerInterfaceTUI} {
		t.Run(string(mode), func(t *testing.T) {
			worker := liveWorker()
			worker.Metadata.WorkspacePath = t.TempDir()
			store := newSQLiteReviewStore(t)
			seedReviewWorker(t, store, worker)
			dataDir := t.TempDir()
			terminal := &fakeRuntime{alive: true, supervisedRecord: true}
			terminalReviewer := &fakeReviewer{}
			chat := &ruleTestChat{sqliteReviewChatController: sqliteReviewChatController{store: store, started: new(ReviewerChatStart)}, alive: true}
			adapter := ruleTestAdapter{reviewerCommandFunc{
				reviewer: terminalReviewer,
				reviewCommand: func(_ context.Context, inv ports.ReviewInvocation) (ports.ReviewCommandSpec, error) {
					terminalReviewer.gotInv = inv
					return ports.ReviewCommandSpec{Argv: []string{executable}, AgentSessionID: "fixture-terminal"}, nil
				},
			}}
			launcher := NewLauncher(singleReviewerResolver{reviewer: adapter}, terminal, dataDir, WithReviewerChat(chat))
			project := &fakeProjects{path: projectRoot, cfg: domain.ProjectConfig{
				DefaultBranch: "upstream/main", ReviewerRules: inlineRule, ReviewerRulesFile: "guide/colors.md",
			}}
			eng := newEngineForTest(store, fakeSessions{rec: worker, ok: true}, prAt("sha1"), project, launcher)
			eng.ruleFiles = ruleFileFunc(func(_ context.Context, repo, branch, path string) (string, error) {
				if repo != projectRoot || branch != "upstream/main" || path != "guide/colors.md" {
					t.Fatalf("rules source = %q, %q, %q", repo, branch, path)
				}
				return "\n" + fileRule + "\n", nil
			})
			launchPass := func(head string) string {
				t.Helper()
				eng.prs = prAt(head)
				res, err := eng.TriggerWithOptions(ctx, worker.ID, TriggerOptions{InterfaceMode: mode})
				if err != nil || !res.Created {
					t.Fatalf("trigger %s = created %v, %v", head, res.Created, err)
				}
				taskPath := filepath.Join(dataDir, "prompts", string(worker.ID), "reviewer", "requests", res.Run.BatchID, res.Run.ID, "task.md")
				body, err := os.ReadFile(taskPath)
				if err != nil {
					t.Fatal(err)
				}
				var delivered string
				if mode == domain.ReviewerInterfaceChat {
					delivered = chat.lastMessage
					if delivered == "" {
						delivered = chat.started.Prompt
					}
				} else {
					delivered = terminalReviewer.gotInv.Prompt
				}
				if !strings.Contains(delivered, filepath.ToSlash(taskPath)) {
					t.Fatal("reviewer did not receive this pass's task file")
				}
				return string(body)
			}
			if task := launchPass("sha1"); !strings.Contains(task, inlineRule+"\n\n"+fileRule) {
				t.Fatal("fresh reviewer did not receive both reviewer rules")
			}

			project.cfg.ReviewerRules = ""
			project.cfg.ReviewerRulesFile = ""
			if task := launchPass("sha2"); strings.Contains(task, inlineRule) || strings.Contains(task, fileRule) || strings.Contains(task, "## Project Reviewer Rules") {
				t.Fatal("new pass used reviewer rules removed from project config")
			}
			if mode == domain.ReviewerInterfaceChat && chat.lastMessage == "" {
				t.Fatal("expected the second pass to notify the existing Chat reviewer")
			}
			if mode == domain.ReviewerInterfaceTUI && terminal.sentMsg == "" {
				t.Fatal("expected the second pass to notify the existing terminal reviewer")
			}

			chat.alive, terminal.alive = false, false
			restored, err := eng.RestoreReviewer(ctx, worker.ID)
			if err != nil || !restored.Restored {
				t.Fatalf("restore reviewer = %v, %v", restored.Restored, err)
			}
			chat.lastMessage, terminal.sentMsg = "", ""
			chat.alive, terminal.alive = true, true
			const updatedRule = "Use amber for the accent label."
			project.cfg.ReviewerRules = updatedRule
			if task := launchPass("sha3"); !strings.Contains(task, updatedRule) || strings.Contains(task, inlineRule) || strings.Contains(task, fileRule) {
				t.Fatal("the restored reviewer did not receive the current inline rules")
			}
			if mode == domain.ReviewerInterfaceChat && chat.lastMessage == "" {
				t.Fatal("expected the third pass to notify the restored Chat reviewer")
			}
			if mode == domain.ReviewerInterfaceTUI && terminal.sentMsg == "" {
				t.Fatal("expected the third pass to notify the restored terminal reviewer")
			}
		})
	}
}

type ruleTestAdapter struct{ reviewerCommandFunc }

func (ruleTestAdapter) ReviewChatHarness() domain.AgentHarness { return domain.HarnessClaudeCode }

type ruleTestChat struct {
	sqliteReviewChatController
	lastMessage string
	alive       bool
}

func (c *ruleTestChat) ReviewChatAlive(string) bool { return c.alive }

func (c *ruleTestChat) RestoreReviewChat(_ context.Context, cfg ReviewerChatStart) (string, error) {
	*c.started = cfg
	return "provider-conversation", nil
}

func (c *ruleTestChat) SendReviewChat(_ context.Context, _, message, _ string) error {
	c.lastMessage = message
	return nil
}

func TestTriggerFailsReviewerRulesFilePreflightBeforeDispatch(t *testing.T) {
	store := &fakeStore{}
	launcher := &fakeLauncher{handle: "review-mer-1"}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"),
		fakeProjects{cfg: domain.ProjectConfig{ReviewerRules: "Use violet for the accent label.", ReviewerRulesFile: "guide/colors.md"}}, launcher)
	missing := errors.New("rules file missing")
	eng.ruleFiles = ruleFileFunc(func(context.Context, string, string, string) (string, error) {
		return "", missing
	})
	_, err := trigger(context.Background(), eng, "mer-1", "", domain.AgentConfig{})
	if !errors.Is(err, missing) || !strings.Contains(err.Error(), "reviewerRulesFile") {
		t.Fatalf("trigger error = %v; want a configured file error", err)
	}
	if launcher.spawned || launcher.notified || len(store.runs) != 1 || store.runs[0].FailureReason != domain.ReviewFailurePreflightFailed {
		t.Fatalf("expected a failed preflight before reviewer dispatch, got runs %+v", store.runs)
	}
}

func TestTriggerFailsOversizedReviewerRulesFilePreflightBeforeDispatch(t *testing.T) {
	store := &fakeStore{}
	launcher := &fakeLauncher{handle: "review-mer-1"}
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"),
		fakeProjects{cfg: domain.ProjectConfig{ReviewerRulesFile: "guide/colors.md"}}, launcher)
	eng.ruleFiles = ruleFileFunc(func(context.Context, string, string, string) (string, error) {
		return strings.Repeat("a", domain.MaxProjectRulesBytes+1), nil
	})
	_, err := trigger(context.Background(), eng, "mer-1", "", domain.AgentConfig{})
	if err == nil || !strings.Contains(err.Error(), "reviewerRulesFile") {
		t.Fatalf("trigger error = %v; want oversized reviewerRulesFile error", err)
	}
	if launcher.spawned || launcher.notified || len(store.runs) != 1 || store.runs[0].FailureReason != domain.ReviewFailurePreflightFailed {
		t.Fatalf("expected a failed preflight before reviewer dispatch, got runs %+v", store.runs)
	}
}

func TestTriggerNeverSendsWorkerRulesToReviewers(t *testing.T) {
	const workerRule = "Run the full build before every commit."
	const orchestratorRule = "Split work into small tasks."
	launcher := &fakeLauncher{handle: "review-mer-1"}
	eng := newEngineForTest(&fakeStore{}, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"),
		fakeProjects{cfg: domain.ProjectConfig{
			AgentRules: workerRule, AgentRulesFile: "AGENTS.md",
			OrchestratorRules: orchestratorRule, OrchestratorRulesFile: "docs/orchestrator.md",
		}}, launcher)
	eng.ruleFiles = ruleFileFunc(func(_ context.Context, _, _, path string) (string, error) {
		t.Fatalf("read %q although no reviewerRulesFile is set", path)
		return "", nil
	})
	if _, err := trigger(context.Background(), eng, "mer-1", "", domain.AgentConfig{}); err != nil {
		t.Fatalf("trigger: %v", err)
	}
	if !launcher.spawned {
		t.Fatal("expected a reviewer launch")
	}
	if launcher.gotSpec.ReviewerRules != "" {
		t.Fatalf("reviewer rules = %q; want none", launcher.gotSpec.ReviewerRules)
	}
	prompt, systemPrompt := reviewTexts(launcher.gotSpec)
	for _, leaked := range []string{workerRule, orchestratorRule} {
		if strings.Contains(prompt, leaked) || strings.Contains(systemPrompt, leaked) {
			t.Fatalf("%q reached the reviewer prompt", leaked)
		}
	}
	if strings.Contains(prompt, "## Project Reviewer Rules") {
		t.Fatal("reviewer prompt has a rules section although no reviewer rules are set")
	}
}

func TestTriggerSendsReviewerRulesToReplacementReviewer(t *testing.T) {
	const rule = "Use violet for the accent label."
	old := domain.Review{ID: "rev-1", SessionID: "mer-1", Harness: domain.ReviewerCodex, ReviewerHandleID: "review-chat:rev-1", InterfaceMode: domain.ReviewerInterfaceChat}
	store := &fakeStore{
		review:  &old,
		reviews: map[domain.ReviewerHarness]domain.Review{domain.ReviewerCodex: old},
		runs:    []domain.ReviewRun{{ID: "run-1", ReviewID: old.ID, SessionID: "mer-1", Harness: domain.ReviewerCodex, PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha1", Status: domain.ReviewRunRunning}},
	}
	launcher := &fakeLauncher{interfaceMode: domain.ReviewerInterfaceChat, alive: true, handle: "review-mer-1"}
	var notified []LaunchSpec
	launcher.onNotify = func(_ string, spec LaunchSpec) { notified = append(notified, spec) }
	eng := newEngineForTest(store, fakeSessions{rec: liveWorker(), ok: true}, prAt("sha1"),
		fakeProjects{cfg: domain.ProjectConfig{ReviewerRules: rule}}, launcher)
	if _, err := triggerWithSourceAndMode(context.Background(), eng, "mer-1", domain.ReviewerCodex, domain.AgentConfig{}, domain.ReviewTriggerManual, domain.ReviewerInterfaceTUI); err != nil {
		t.Fatalf("switch to Terminal: %v", err)
	}
	if len(launcher.specs) == 0 || !launcher.specs[0].DeferInitialMessage {
		t.Fatalf("expected an idle replacement launch, got %+v", launcher.specs)
	}
	if len(notified) != 1 || notified[0].ReviewerRules != rule {
		t.Fatalf("replacement reviewer's pass = %+v; want reviewer rules %q", notified, rule)
	}
}
