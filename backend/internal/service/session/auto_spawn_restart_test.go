package session

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sync/atomic"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/automation"
	sessionmanager "github.com/aoagents/agent-orchestrator/backend/internal/session_manager"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
	sqlitestore "github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/store"
)

type restartLab struct {
	store    *sqlitestore.Store
	now      time.Time
	fc       *fakeCommander
	attempts int
}

func newRestartLab(t *testing.T) *restartLab {
	t.Helper()
	lab := &restartLab{store: sqlitetest.MustOpen(t), now: time.Date(2026, 11, 27, 4, 0, 0, 0, time.UTC)}
	if err := lab.store.UpsertProject(t.Context(), domain.ProjectRecord{ID: "mer", Path: t.TempDir(), RegisteredAt: lab.now, Config: domain.ProjectConfig{AgentConfig: domain.AgentConfig{Model: "old-model"}}}); err != nil {
		t.Fatal(err)
	}
	lab.fc = &fakeCommander{spawnHook: func(context.Context) { lab.attempts++ }, spawnErr: fmt.Errorf("spawn: %w", sessionmanager.ErrWorkspaceCreate)}
	return lab
}

func (lab *restartLab) daemon() *Service {
	return NewWithDeps(Deps{Manager: lab.fc, Store: lab.store, Clock: func() time.Time { return lab.now }})
}

func (lab *restartLab) start(t *testing.T, svc *Service) error {
	t.Helper()
	lab.now = lab.now.Add(15 * time.Second)
	_, _, _, err := svc.Spawn(t.Context(), intakeStart)
	return err
}

func (lab *restartLab) project(t *testing.T) domain.ProjectRecord {
	t.Helper()
	project, ok, err := lab.store.GetProject(t.Context(), "mer")
	if err != nil || !ok {
		t.Fatalf("project = %v, %v", ok, err)
	}
	return project
}

func TestAutoSpawnPauseSurvivesDaemonRestart(t *testing.T) {
	lab := newRestartLab(t)
	svc := lab.daemon()
	for i := 0; i < autoSpawnFailureLimit; i++ {
		_ = lab.start(t, svc)
	}
	if err := lab.start(t, svc); spawnCode(err) != "AUTO_SPAWN_PAUSED" {
		t.Fatalf("before restart = %v, want AUTO_SPAWN_PAUSED", err)
	}
	pausedAt := lab.now.Add(-15 * time.Second)

	svc = lab.daemon()
	pauses := svc.AutoSpawnPauses(t.Context(), lab.project(t))
	if len(pauses) != 1 || pauses[0].ErrorCode != "WORKSPACE_CREATE_FAILED" || pauses[0].Failures != autoSpawnFailureLimit || !pauses[0].PausedAt.Equal(pausedAt) {
		t.Fatalf("pauses right after restart = %+v, want the WORKSPACE_CREATE_FAILED pause from %s", pauses, pausedAt)
	}
	for i := 0; i < 5; i++ {
		if err := lab.start(t, svc); spawnCode(err) != "AUTO_SPAWN_PAUSED" {
			t.Fatalf("start %d after restart = %v, want AUTO_SPAWN_PAUSED", i+1, err)
		}
	}
	if lab.attempts != autoSpawnFailureLimit {
		t.Fatalf("attempts = %d after restart, want %d: a restart must not grant new tries", lab.attempts, autoSpawnFailureLimit)
	}

	lab.now = pausedAt.Add(autoSpawnCooldown - 15*time.Second)
	if err := lab.start(t, svc); spawnCode(err) != "WORKSPACE_CREATE_FAILED" || lab.attempts != autoSpawnFailureLimit+1 {
		t.Fatalf("probe at the cooldown = %v after %d attempts, want one real attempt", err, lab.attempts)
	}
	if err := lab.start(t, svc); spawnCode(err) != "AUTO_SPAWN_PAUSED" || lab.attempts != autoSpawnFailureLimit+1 {
		t.Fatalf("after the failed probe = %v after %d attempts, want paused again", err, lab.attempts)
	}

	svc = lab.daemon()
	if err := lab.start(t, svc); spawnCode(err) != "AUTO_SPAWN_PAUSED" || lab.attempts != autoSpawnFailureLimit+1 {
		t.Fatalf("after a second restart = %v after %d attempts, want paused", err, lab.attempts)
	}
}

func TestAutoSpawnPauseIsServedIdenticallyAfterRestart(t *testing.T) {
	lab := newRestartLab(t)
	lab.now = lab.now.Add(123456789 * time.Nanosecond)
	svc := lab.daemon()
	for i := 0; i < autoSpawnFailureLimit; i++ {
		_ = lab.start(t, svc)
	}
	served := func(svc *Service) string {
		t.Helper()
		pauses := svc.AutoSpawnPauses(t.Context(), lab.project(t))
		if len(pauses) != 1 {
			t.Fatalf("pauses = %+v, want one", pauses)
		}
		body, err := json.Marshal(pauses)
		if err != nil {
			t.Fatal(err)
		}
		return string(body)
	}
	before := served(svc)
	if after := served(lab.daemon()); after != before {
		t.Fatalf("pause served after a restart = %s, want the one served before it: %s", after, before)
	}
}

func TestAutoSpawnRestartMidProbeWaitsAFullCooldown(t *testing.T) {
	lab := newRestartLab(t)
	svc := lab.daemon()
	for i := 0; i < autoSpawnFailureLimit; i++ {
		_ = lab.start(t, svc)
	}
	lab.now = lab.now.Add(autoSpawnCooldown)
	key := autoSpawnKey{project: "mer", model: "old-model", kind: domain.KindWorker}
	if _, pause := svc.autoSpawns.begin(t.Context(), key, autoSpawnSettings(lab.project(t)), true, lab.now); pause != nil {
		t.Fatalf("probe refused: %+v", pause)
	}
	probeAt := lab.now

	svc = lab.daemon()
	if err := lab.start(t, svc); spawnCode(err) != "AUTO_SPAWN_PAUSED" {
		t.Fatalf("after restart mid-probe = %v, want paused", err)
	}
	lab.now = probeAt.Add(autoSpawnCooldown - 15*time.Second)
	before := lab.attempts
	if err := lab.start(t, svc); spawnCode(err) != "WORKSPACE_CREATE_FAILED" || lab.attempts != before+1 {
		t.Fatalf("probe a cooldown after the lost one = %v, want one real attempt", err)
	}
}

func TestAutoSpawnFailureCountSurvivesDaemonRestart(t *testing.T) {
	lab := newRestartLab(t)
	svc := lab.daemon()
	for i := 0; i < autoSpawnFailureLimit-1; i++ {
		_ = lab.start(t, svc)
	}
	svc = lab.daemon()
	if err := lab.start(t, svc); spawnCode(err) != "WORKSPACE_CREATE_FAILED" {
		t.Fatalf("third failure = %v", err)
	}
	if err := lab.start(t, svc); spawnCode(err) != "AUTO_SPAWN_PAUSED" || lab.attempts != autoSpawnFailureLimit {
		t.Fatalf("after %d failures across a restart = %v, want AUTO_SPAWN_PAUSED", lab.attempts, err)
	}
}

func TestAutoSpawnStoredStreakEndsOnSuccessOrSettingsChange(t *testing.T) {
	pause := func(t *testing.T) *restartLab {
		lab := newRestartLab(t)
		svc := lab.daemon()
		for i := 0; i < autoSpawnFailureLimit; i++ {
			_ = lab.start(t, svc)
		}
		return lab
	}
	stored := func(t *testing.T, lab *restartLab) int {
		rows, err := lab.store.ListAutoSpawnStreaks(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		return len(rows)
	}

	t.Run("manual success", func(t *testing.T) {
		lab := pause(t)
		svc := lab.daemon()
		lab.fc.spawnErr = nil
		if _, _, _, err := svc.Spawn(t.Context(), manualStart); err != nil {
			t.Fatalf("manual start = %v", err)
		}
		if n := stored(t, lab); n != 0 {
			t.Fatalf("stored streaks after a manual success = %d, want 0", n)
		}
		lab.fc.spawnErr = fmt.Errorf("spawn: %w", sessionmanager.ErrWorkspaceCreate)
		if err := lab.start(t, lab.daemon()); spawnCode(err) == "AUTO_SPAWN_PAUSED" {
			t.Fatal("a cleared pause came back after a restart")
		}
	})

	t.Run("settings change", func(t *testing.T) {
		lab := pause(t)
		project := lab.project(t)
		project.Config.AgentConfig.Model = "new-model"
		if err := lab.store.UpsertProject(t.Context(), project); err != nil {
			t.Fatal(err)
		}
		svc := lab.daemon()
		if pauses := svc.AutoSpawnPauses(t.Context(), project); len(pauses) != 0 {
			t.Fatalf("pauses after a settings change = %+v", pauses)
		}
		if n := stored(t, lab); n != 0 {
			t.Fatalf("stored streaks after a settings change = %d, want 0", n)
		}
	})
}

func TestAutoSpawnStaleStreaksArePrunedOnStart(t *testing.T) {
	lab := newRestartLab(t)
	svc := lab.daemon()
	for i := 0; i < autoSpawnFailureLimit-1; i++ {
		_ = lab.start(t, svc)
	}
	lab.now = lab.now.Add(autoSpawnStaleAfter + time.Minute)
	svc = lab.daemon()
	svc.AutoSpawnPauses(t.Context(), lab.project(t))
	if rows, err := lab.store.ListAutoSpawnStreaks(t.Context()); err != nil || len(rows) != 0 {
		t.Fatalf("streak idle for a day = %+v, %v; want pruned", rows, err)
	}
	for i := 0; i < autoSpawnFailureLimit-1; i++ {
		if err := lab.start(t, svc); spawnCode(err) == "AUTO_SPAWN_PAUSED" {
			t.Fatal("a pruned streak still counted")
		}
	}
}

func TestScheduledRunMakesNoAttemptsAfterRestartWhilePaused(t *testing.T) {
	ctx := context.Background()
	lab := newRestartLab(t)
	ids := 0
	newID := func() string { ids++; return fmt.Sprint(ids) }
	clock := func() time.Time { return lab.now }
	if _, err := lab.store.CreateAutomation(ctx, domain.Automation{
		ID: "automation-1", ProjectID: "mer", DisplayName: "Minutely", Prompt: "Review", Kind: domain.KindWorker,
		RRuleText: "DTSTART:20261127T040000Z\nRRULE:FREQ=MINUTELY", Timezone: "UTC", Enabled: true, NextRunAt: lab.now, CreatedAt: lab.now, UpdatedAt: lab.now,
	}); err != nil {
		t.Fatal(err)
	}
	run := func(ticks int) {
		scheduler := automation.New(automation.Deps{Store: lab.store, Spawner: automationSpawner{lab.daemon()}, Clock: clock, NewID: newID})
		for tick := 0; tick < ticks; tick++ {
			_ = scheduler.Tick(ctx, lab.now)
			lab.now = lab.now.Add(15 * time.Second)
		}
	}
	run(20)
	if lab.attempts != autoSpawnFailureLimit {
		t.Fatalf("attempts before restart = %d, want %d", lab.attempts, autoSpawnFailureLimit)
	}
	run(20)
	if lab.attempts != autoSpawnFailureLimit {
		t.Fatalf("attempts after restart = %d, want still %d", lab.attempts, autoSpawnFailureLimit)
	}
}

type flakyStreakStore struct {
	*sqlitestore.Store
	failed bool
}

func (s *flakyStreakStore) ListAutoSpawnStreaks(ctx context.Context) ([]domain.AutoSpawnStreak, error) {
	if !s.failed {
		s.failed = true
		return nil, errors.New("database is locked")
	}
	return s.Store.ListAutoSpawnStreaks(ctx)
}

func TestAutoSpawnSuccessBeforeLoadIsNotUndoneByStoredPause(t *testing.T) {
	lab := newRestartLab(t)
	svc := lab.daemon()
	for i := 0; i < autoSpawnFailureLimit; i++ {
		_ = lab.start(t, svc)
	}
	svc = NewWithDeps(Deps{Manager: lab.fc, Store: &flakyStreakStore{Store: lab.store}, Clock: func() time.Time { return lab.now }})
	lab.fc.spawnErr = nil
	if err := lab.start(t, svc); err != nil {
		t.Fatalf("start while the store is unreadable = %v", err)
	}
	if pauses := svc.AutoSpawnPauses(t.Context(), lab.project(t)); len(pauses) != 0 {
		t.Fatalf("pauses after a success = %+v, want none", pauses)
	}
	if rows, err := lab.store.ListAutoSpawnStreaks(t.Context()); err != nil || len(rows) != 0 {
		t.Fatalf("stored streaks after a success = %+v, %v; want none", rows, err)
	}
	lab.fc.spawnErr = fmt.Errorf("spawn: %w", sessionmanager.ErrWorkspaceCreate)
	if err := lab.start(t, lab.daemon()); spawnCode(err) == "AUTO_SPAWN_PAUSED" {
		t.Fatal("a cleared pause came back after a restart")
	}
}

func TestAutoSpawnShutdownCancelledProbeClearsStoredStreak(t *testing.T) {
	lab := newRestartLab(t)
	svc := lab.daemon()
	for i := 0; i < autoSpawnFailureLimit; i++ {
		_ = lab.start(t, svc)
	}
	lab.now = lab.now.Add(autoSpawnCooldown)
	stopped, stop := context.WithCancel(context.Background())
	svc = NewWithDeps(Deps{Manager: lab.fc, Store: lab.store, Clock: func() time.Time { return lab.now }, BackgroundContext: stopped})
	svc.AutoSpawnPauses(t.Context(), lab.project(t))
	stop()
	lab.fc.spawnErr = fmt.Errorf("spawn: %w", context.Canceled)
	if err := lab.start(t, svc); spawnCode(err) == "AUTO_SPAWN_PAUSED" {
		t.Fatalf("probe = %v, want it admitted", err)
	}
	if rows, err := lab.store.ListAutoSpawnStreaks(t.Context()); err != nil || len(rows) != 0 {
		t.Fatalf("stored streaks after a cancelled probe = %+v, %v; want none", rows, err)
	}
}

func TestAgentSpawnPauseDoesNotReplaceStoredIntakeStreak(t *testing.T) {
	lab := newRestartLab(t)
	svc := lab.daemon()
	if err := lab.start(t, svc); spawnCode(err) != "WORKSPACE_CREATE_FAILED" {
		t.Fatalf("intake start = %v, want WORKSPACE_CREATE_FAILED", err)
	}

	lab.fc.spawnErr = fmt.Errorf("spawn: %w", sessionmanager.ErrUnsupportedModel)
	for i := 0; i < autoSpawnFailureLimit; i++ {
		lab.now = lab.now.Add(15 * time.Second)
		if _, _, _, err := svc.Spawn(t.Context(), agentStart); spawnCode(err) != "UNSUPPORTED_MODEL" {
			t.Fatalf("agent attempt %d = %v, want UNSUPPORTED_MODEL", i+1, err)
		}
	}
	if _, _, _, err := svc.Spawn(t.Context(), agentStart); spawnCode(err) != "AUTO_SPAWN_PAUSED" {
		t.Fatalf("agent before restart = %v, want AUTO_SPAWN_PAUSED", err)
	}

	svc = lab.daemon()
	if pauses := svc.AutoSpawnPauses(t.Context(), lab.project(t)); len(pauses) != 0 {
		t.Fatalf("pauses after restart = %+v, want no persisted agent pause", pauses)
	}
	lab.fc.spawnErr = fmt.Errorf("spawn: %w", sessionmanager.ErrWorkspaceCreate)
	for i := 1; i < autoSpawnFailureLimit; i++ {
		if err := lab.start(t, svc); spawnCode(err) != "WORKSPACE_CREATE_FAILED" {
			t.Fatalf("intake attempt %d after restart = %v, want WORKSPACE_CREATE_FAILED", i, err)
		}
	}
	if err := lab.start(t, svc); spawnCode(err) != "AUTO_SPAWN_PAUSED" {
		t.Fatalf("intake after restart = %v, want retained streak to pause launch", err)
	}
}

type outageStore struct {
	*sqlitestore.Store
	failList, failSave, failDelete bool
}

func (s *outageStore) ListAutoSpawnStreaks(ctx context.Context) ([]domain.AutoSpawnStreak, error) {
	if s.failList {
		s.failList = false
		return nil, errors.New("database is locked")
	}
	return s.Store.ListAutoSpawnStreaks(ctx)
}

func (s *outageStore) SaveAutoSpawnStreak(ctx context.Context, streak domain.AutoSpawnStreak) error {
	if s.failSave {
		return errors.New("database is locked")
	}
	return s.Store.SaveAutoSpawnStreak(ctx, streak)
}

func (s *outageStore) DeleteAutoSpawnStreak(ctx context.Context, streak domain.AutoSpawnStreak) error {
	if s.failDelete {
		return errors.New("database is locked")
	}
	return s.Store.DeleteAutoSpawnStreak(ctx, streak)
}

func (lab *restartLab) daemonOver(store *outageStore) *Service {
	return NewWithDeps(Deps{Manager: lab.fc, Store: store, Clock: func() time.Time { return lab.now }})
}

func (lab *restartLab) pause(t *testing.T) {
	t.Helper()
	svc := lab.daemon()
	for i := 0; i < autoSpawnFailureLimit; i++ {
		_ = lab.start(t, svc)
	}
}

func (lab *restartLab) storedStreaks(t *testing.T) []domain.AutoSpawnStreak {
	t.Helper()
	rows, err := lab.store.ListAutoSpawnStreaks(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	return rows
}

func TestAutoSpawnPendingStartAcrossLoadClearsStoredPause(t *testing.T) {
	lab := newRestartLab(t)
	lab.pause(t)
	svc := lab.daemonOver(&outageStore{Store: lab.store, failList: true})
	attempt := openBreakerAttempt(t, svc, intakeStart)
	svc.AutoSpawnPauses(t.Context(), lab.project(t))
	svc.settleAutoSpawn(t.Context(), attempt, true, nil)
	if rows := lab.storedStreaks(t); len(rows) != 0 {
		t.Fatalf("stored streaks after the pending start succeeded = %+v, want none", rows)
	}
}

func TestAutoSpawnFailedProbeSaveIsRetried(t *testing.T) {
	lab := newRestartLab(t)
	lab.pause(t)
	lab.now = lab.now.Add(autoSpawnCooldown)
	store := &outageStore{Store: lab.store}
	svc := lab.daemonOver(store)
	svc.AutoSpawnPauses(t.Context(), lab.project(t))
	store.failSave = true
	_ = openBreakerAttempt(t, svc, intakeStart)
	store.failSave = false
	lab.now = lab.now.Add(time.Minute)
	if pauses := svc.AutoSpawnPauses(t.Context(), lab.project(t)); len(pauses) != 1 {
		t.Fatalf("pauses during the probe = %+v, want one", pauses)
	}
	if err := lab.start(t, lab.daemon()); spawnCode(err) != "AUTO_SPAWN_PAUSED" {
		t.Fatalf("start after a restart mid-probe = %v, want AUTO_SPAWN_PAUSED", err)
	}
}

func TestAutoSpawnFailedDeleteIsRetried(t *testing.T) {
	lab := newRestartLab(t)
	lab.pause(t)
	store := &outageStore{Store: lab.store}
	svc := lab.daemonOver(store)
	svc.AutoSpawnPauses(t.Context(), lab.project(t))
	store.failDelete = true
	lab.fc.spawnErr = nil
	if _, _, _, err := svc.Spawn(t.Context(), manualStart); err != nil {
		t.Fatalf("manual start = %v", err)
	}
	store.failDelete = false
	lab.now = lab.now.Add(time.Minute)
	svc.AutoSpawnPauses(t.Context(), lab.project(t))
	if rows := lab.storedStreaks(t); len(rows) != 0 {
		t.Fatalf("stored streaks after the store recovered = %+v, want none", rows)
	}
}

func TestAutoSpawnManualSuccessBeforeLoadClearsStoredPause(t *testing.T) {
	lab := newRestartLab(t)
	lab.pause(t)
	svc := lab.daemonOver(&outageStore{Store: lab.store, failList: true})
	lab.fc.spawnErr = nil
	if _, _, _, err := svc.Spawn(t.Context(), manualStart); err != nil {
		t.Fatalf("manual start = %v", err)
	}
	lab.now = lab.now.Add(autoSpawnStoreRetry)
	if pauses := svc.AutoSpawnPauses(t.Context(), lab.project(t)); len(pauses) != 0 {
		t.Fatalf("pauses after a manual success = %+v, want none", pauses)
	}
	if rows := lab.storedStreaks(t); len(rows) != 0 {
		t.Fatalf("stored streaks after a manual success = %+v, want none", rows)
	}
}

type hungStore struct {
	*sqlitestore.Store
	deletes atomic.Int32
}

func (s *hungStore) DeleteAutoSpawnStreak(ctx context.Context, _ domain.AutoSpawnStreak) error {
	s.deletes.Add(1)
	<-ctx.Done()
	return ctx.Err()
}

func TestAutoSpawnRetryPassSharesOneDeadline(t *testing.T) {
	lab := newRestartLab(t)
	store := &hungStore{Store: lab.store}
	svc := NewWithDeps(Deps{Manager: lab.fc, Store: store, Clock: func() time.Time { return lab.now }})
	svc.AutoSpawnPauses(t.Context(), lab.project(t))
	b := &svc.autoSpawns
	b.undeleted = map[autoSpawnKey]bool{}
	for _, automation := range []domain.AutomationID{"a", "b", "c"} {
		b.undeleted[autoSpawnKey{project: "mer", automation: automation, kind: domain.KindWorker}] = true
	}
	started := time.Now()
	svc.AutoSpawnPauses(t.Context(), lab.project(t))
	if took := time.Since(started); took > autoSpawnStoreTimeout+2*time.Second {
		t.Fatalf("one pass took %s with %d hung deletes, want one shared %s deadline", took, store.deletes.Load(), autoSpawnStoreTimeout)
	}
	if n := len(b.undeleted); n != 3 {
		t.Fatalf("pending deletes = %d, want all 3 kept for later", n)
	}
}

type hungListStore struct {
	*sqlitestore.Store
	lists atomic.Int32
}

func (s *hungListStore) ListAutoSpawnStreaks(ctx context.Context) ([]domain.AutoSpawnStreak, error) {
	s.lists.Add(1)
	<-ctx.Done()
	return nil, ctx.Err()
}

func TestAutoSpawnFailedLoadBacksOff(t *testing.T) {
	lab := newRestartLab(t)
	store := &hungListStore{Store: lab.store}
	svc := NewWithDeps(Deps{Manager: lab.fc, Store: store, Clock: func() time.Time { return lab.now }})
	svc.AutoSpawnPauses(t.Context(), lab.project(t))
	started := time.Now()
	svc.AutoSpawnPauses(t.Context(), lab.project(t))
	if took := time.Since(started); took > time.Second || store.lists.Load() != 1 {
		t.Fatalf("second read took %s after %d loads, want no new load within the backoff", took, store.lists.Load())
	}
	lab.now = lab.now.Add(autoSpawnStoreRetry)
	svc.AutoSpawnPauses(t.Context(), lab.project(t))
	if n := store.lists.Load(); n != 2 {
		t.Fatalf("loads after the backoff = %d, want a retry", n)
	}
}
