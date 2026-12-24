package session

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	sessionmanager "github.com/aoagents/agent-orchestrator/backend/internal/session_manager"
)

func newBreakerService(t *testing.T) (*Service, *fakeStore, *fakeCommander, *int) {
	t.Helper()
	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer", Config: domain.ProjectConfig{AgentConfig: domain.AgentConfig{Model: "old-model"}}}
	attempts := 0
	fc := &fakeCommander{spawnHook: func(context.Context) { attempts++ }}
	svc := NewWithDeps(Deps{Manager: fc, Store: st})
	now := time.Date(2026, 11, 11, 0, 0, 0, 0, time.UTC)
	svc.clock = stepClock(&now)
	return svc, st, fc, &attempts
}

// stepClock moves 15s, one scheduler tick, on every read, so consecutive
// failures are far enough apart to count.
func stepClock(now *time.Time) func() time.Time {
	return func() time.Time {
		*now = now.Add(15 * time.Second)
		return *now
	}
}

var (
	intakeStart = ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindWorker, CreatedBy: domain.SessionCreatedByAutomation}
	manualStart = ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindWorker}
)

func spawnCode(err error) string {
	var apiErr *apierr.Error
	if errors.As(err, &apiErr) {
		return apiErr.Code
	}
	return ""
}

func TestAutoSpawnStopsAfterThreeIdenticalFailures(t *testing.T) {
	svc, _, fc, attempts := newBreakerService(t)
	fc.spawnErr = fmt.Errorf("spawn: %w", sessionmanager.ErrUnsupportedModel)
	for i := 0; i < autoSpawnFailureLimit; i++ {
		if _, _, _, err := svc.Spawn(context.Background(), intakeStart); spawnCode(err) == "AUTO_SPAWN_PAUSED" {
			t.Fatalf("attempt %d was refused before the limit", i+1)
		}
	}
	_, _, _, err := svc.Spawn(context.Background(), intakeStart)
	if spawnCode(err) != "AUTO_SPAWN_PAUSED" || *attempts != autoSpawnFailureLimit {
		t.Fatalf("fourth automatic start = %v after %d attempts, want AUTO_SPAWN_PAUSED without a new attempt", err, *attempts)
	}
	// Schedules are automatic too.
	runID := domain.AutomationRunID("run-1")
	if _, _, _, err := svc.Spawn(context.Background(), ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindWorker, AutomationRunID: &runID}); spawnCode(err) != "AUTO_SPAWN_PAUSED" {
		t.Fatalf("scheduled start = %v, want AUTO_SPAWN_PAUSED", err)
	}
	pauses := svc.AutoSpawnPauses(context.Background(), domain.ProjectRecord{ID: "mer", Config: domain.ProjectConfig{AgentConfig: domain.AgentConfig{Model: "old-model"}}})
	if len(pauses) != 1 || pauses[0].ErrorCode != "UNSUPPORTED_MODEL" || pauses[0].Failures != autoSpawnFailureLimit {
		t.Fatalf("pauses = %+v, want one UNSUPPORTED_MODEL pause after %d failures", pauses, autoSpawnFailureLimit)
	}

	// A manual start is never paused, and its success re-arms automatic starts.
	fc.spawnErr = nil
	if _, _, _, err := svc.Spawn(context.Background(), manualStart); err != nil {
		t.Fatalf("manual start = %v, want it to run while automatic starts are paused", err)
	}
	if _, _, _, err := svc.Spawn(context.Background(), intakeStart); err != nil {
		t.Fatalf("automatic start after a success = %v, want it to run", err)
	}
}

func TestAutoSpawnCountsOnlyIdenticalConsecutiveFailures(t *testing.T) {
	svc, _, fc, _ := newBreakerService(t)
	for _, stage := range []error{sessionmanager.ErrUnsupportedModel, sessionmanager.ErrUnsupportedModel, sessionmanager.ErrWorkspaceCreate, sessionmanager.ErrWorkspaceCreate} {
		fc.spawnErr = fmt.Errorf("spawn: %w", stage)
		if _, _, _, err := svc.Spawn(context.Background(), intakeStart); spawnCode(err) == "AUTO_SPAWN_PAUSED" {
			t.Fatal("two different failure codes tripped the breaker")
		}
	}
	// Manual failures do not count either.
	svc2, _, fc2, _ := newBreakerService(t)
	fc2.spawnErr = fmt.Errorf("spawn: %w", sessionmanager.ErrUnsupportedModel)
	for i := 0; i < 5; i++ {
		_, _, _, _ = svc2.Spawn(context.Background(), manualStart)
	}
	if _, _, _, err := svc2.Spawn(context.Background(), intakeStart); spawnCode(err) == "AUTO_SPAWN_PAUSED" {
		t.Fatal("manual failures paused automatic starts")
	}
}

func TestAutoSpawnResumesWhenProjectAgentSettingsChange(t *testing.T) {
	svc, st, fc, attempts := newBreakerService(t)
	fc.spawnErr = fmt.Errorf("spawn: %w", sessionmanager.ErrUnsupportedModel)
	for i := 0; i <= autoSpawnFailureLimit; i++ {
		_, _, _, _ = svc.Spawn(context.Background(), intakeStart)
	}
	before := *attempts
	project := st.projects["mer"]
	project.Config.AgentConfig.Model = "new-model"
	st.projects["mer"] = project
	fc.spawnErr = nil
	if _, _, _, err := svc.Spawn(context.Background(), intakeStart); err != nil || *attempts != before+1 {
		t.Fatalf("automatic start after a model change = %v, want a new attempt", err)
	}
}

func openBreakerAttempt(t *testing.T, svc *Service, cfg ports.SpawnConfig) *autoSpawnAttempt {
	t.Helper()
	var attempt *autoSpawnAttempt
	_, _, _, err := svc.spawnUnlessAutoPaused(t.Context(), cfg, func(ctx context.Context, _ ports.SpawnConfig) (domain.Session, int, int, error) {
		attempt = autoSpawnAttemptFrom(ctx)
		return domain.Session{SessionRecord: domain.SessionRecord{ProvisionState: domain.SessionProvisionProvisioning}}, 0, 0, nil
	})
	if err != nil {
		t.Fatalf("admit attempt: %v", err)
	}
	return attempt
}

func TestAsyncScheduledStartFailuresCount(t *testing.T) {
	svc, _, _, _ := newBreakerService(t)
	runID := domain.AutomationRunID("run-1")
	cfg := ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindOrchestrator, AutomationRunID: &runID}
	for i := 0; i < autoSpawnFailureLimit; i++ {
		svc.settleAutoSpawn(openBreakerAttempt(t, svc, cfg), false, sessionmanager.ErrUnsupportedModel)
	}
	if _, _, _, err := svc.Spawn(t.Context(), cfg); spawnCode(err) != "AUTO_SPAWN_PAUSED" {
		t.Fatalf("scheduled start = %v", err)
	}
	svc2, _, _, _ := newBreakerService(t)
	for i := 0; i < 5; i++ {
		svc2.settleAutoSpawn(openBreakerAttempt(t, svc2, cfg), false, context.Canceled)
	}
	if _, _, _, err := svc2.Spawn(t.Context(), intakeStart); spawnCode(err) == "AUTO_SPAWN_PAUSED" {
		t.Fatal("canceled starts paused intake")
	}
}

// Schedules retried RUNTIME_CREATE_FAILED (internal kind) and
// WORKSPACE_CREATE_FAILED (outside the old config-failure list) every tick all
// day. Any failure repeated identically three times now pauses.
func TestAutoSpawnAnyRepeatedFailurePauses(t *testing.T) {
	for _, tc := range []struct {
		failure error
		code    string
	}{
		{fmt.Errorf("spawn: %w: agent exited", sessionmanager.ErrRuntimeCreate), "RUNTIME_CREATE_FAILED"},
		{fmt.Errorf("spawn: %w", sessionmanager.ErrWorkspaceCreate), "WORKSPACE_CREATE_FAILED"},
		{context.DeadlineExceeded, "SPAWN_TIMEOUT"},
		{errors.New("disk stall"), "SPAWN_INTERNAL"},
	} {
		t.Run(tc.code, func(t *testing.T) {
			svc, st, fc, attempts := newBreakerService(t)
			fc.spawnErr = tc.failure
			for i := 0; i < autoSpawnFailureLimit; i++ {
				if _, _, _, err := svc.Spawn(t.Context(), intakeStart); spawnCode(err) != tc.code {
					t.Fatalf("attempt %d = %v, want %s", i+1, err, tc.code)
				}
			}
			_, _, _, err := svc.Spawn(t.Context(), intakeStart)
			if spawnCode(err) != "AUTO_SPAWN_PAUSED" || *attempts != autoSpawnFailureLimit {
				t.Fatalf("fourth start = %v after %d attempts, want AUTO_SPAWN_PAUSED", err, *attempts)
			}
			if !strings.Contains(err.Error(), "after 3 failed starts") {
				t.Fatalf("pause reason = %q, want the failure count", err.Error())
			}
			pauses := svc.AutoSpawnPauses(t.Context(), st.projects["mer"])
			if len(pauses) != 1 || pauses[0].ErrorCode != tc.code || pauses[0].Message == "" {
				t.Fatalf("pauses = %+v, want one readable %s pause", pauses, tc.code)
			}
			// A manual start in the same project still runs.
			if _, _, _, err := svc.Spawn(t.Context(), manualStart); spawnCode(err) == "AUTO_SPAWN_PAUSED" || *attempts != autoSpawnFailureLimit+1 {
				t.Fatalf("manual start = %v, want it attempted", err)
			}
		})
	}
}

func TestAutoSpawnInternalPauseHidesRawCause(t *testing.T) {
	svc, st, fc, _ := newBreakerService(t)
	fc.spawnErr = fmt.Errorf("spawn: %w: /Users/someone/secret exited 1", sessionmanager.ErrRuntimeCreate)
	for i := 0; i < autoSpawnFailureLimit; i++ {
		_, _, _, _ = svc.Spawn(t.Context(), intakeStart)
	}
	pauses := svc.AutoSpawnPauses(t.Context(), st.projects["mer"])
	if len(pauses) != 1 || pauses[0].Message != "The agent could not be started (RUNTIME_CREATE_FAILED)." {
		t.Fatalf("pauses = %+v", pauses)
	}
}

func TestAutoSpawnDifferentFailureOrSuccessBreaksTheStreak(t *testing.T) {
	svc, _, fc, attempts := newBreakerService(t)
	runtime := fmt.Errorf("spawn: %w", sessionmanager.ErrRuntimeCreate)
	for _, failure := range []error{runtime, runtime, context.DeadlineExceeded, runtime, runtime, nil, runtime, runtime} {
		fc.spawnErr = failure
		if _, _, _, err := svc.Spawn(t.Context(), intakeStart); spawnCode(err) == "AUTO_SPAWN_PAUSED" {
			t.Fatal("a broken streak paused automatic starts")
		}
	}
	if *attempts != 8 {
		t.Fatalf("attempts = %d, want all 8 to run", *attempts)
	}
	fc.spawnErr = runtime
	_, _, _, _ = svc.Spawn(t.Context(), intakeStart)
	if _, _, _, err := svc.Spawn(t.Context(), intakeStart); spawnCode(err) != "AUTO_SPAWN_PAUSED" {
		t.Fatalf("third identical failure after the success = %v, want a pause", err)
	}
}

// Tracker intake starts every new issue in one loop, so one outage fails
// several within milliseconds. That burst counts once.
func TestAutoSpawnBurstWithinOnePollCountsOnce(t *testing.T) {
	svc, _, fc, attempts := newBreakerService(t)
	now := time.Date(2026, 11, 11, 0, 0, 0, 0, time.UTC)
	svc.clock = func() time.Time { return now }
	fc.spawnErr = fmt.Errorf("spawn: %w", sessionmanager.ErrWorkspaceCreate)
	for poll := 0; poll < autoSpawnFailureLimit-1; poll++ {
		for issue := 0; issue < 5; issue++ {
			if _, _, _, err := svc.Spawn(t.Context(), intakeStart); spawnCode(err) == "AUTO_SPAWN_PAUSED" {
				t.Fatalf("poll %d issue %d paused intake", poll+1, issue+1)
			}
		}
		now = now.Add(time.Minute)
	}
	if *attempts != 10 {
		t.Fatalf("attempts = %d, want 10", *attempts)
	}
	_, _, _, _ = svc.Spawn(t.Context(), intakeStart)
	if _, _, _, err := svc.Spawn(t.Context(), intakeStart); spawnCode(err) != "AUTO_SPAWN_PAUSED" {
		t.Fatalf("third poll = %v, want a pause after failures in three polls", err)
	}
}

// One automation's failures must not pause another with the same launch
// configuration, nor tracker intake.
func TestAutoSpawnAutomationsAreIsolated(t *testing.T) {
	svc, _, fc, _ := newBreakerService(t)
	runID := domain.AutomationRunID("run-1")
	broken := ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindWorker, AutomationRunID: &runID, AutomationID: "automation-broken"}
	healthy := broken
	healthy.AutomationID = "automation-healthy"
	fc.spawnErr = fmt.Errorf("spawn: %w", sessionmanager.ErrSpawnDeliverPrompt)
	for i := 0; i < autoSpawnFailureLimit; i++ {
		_, _, _, _ = svc.Spawn(t.Context(), broken)
	}
	if _, _, _, err := svc.Spawn(t.Context(), broken); spawnCode(err) != "AUTO_SPAWN_PAUSED" {
		t.Fatalf("broken automation = %v, want paused", err)
	}
	fc.spawnErr = nil
	if _, _, _, err := svc.Spawn(t.Context(), healthy); err != nil {
		t.Fatalf("healthy automation = %v, want it to run", err)
	}
	if _, _, _, err := svc.Spawn(t.Context(), intakeStart); err != nil {
		t.Fatalf("tracker intake = %v, want it to run", err)
	}
}

// The pause tells people to start the configuration manually to retry sooner,
// so a manual success must end an automation's pause, and only for its own
// launch configuration.
func TestAutoSpawnManualSuccessEndsAutomationPause(t *testing.T) {
	svc, _, fc, _ := newBreakerService(t)
	runID := domain.AutomationRunID("run-1")
	scheduled := ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindWorker, AutomationRunID: &runID, AutomationID: "automation-1"}
	other := scheduled
	other.AgentConfig.Model = "other-model"
	fc.spawnErr = fmt.Errorf("spawn: %w", sessionmanager.ErrRuntimeCreate)
	for i := 0; i < autoSpawnFailureLimit; i++ {
		_, _, _, _ = svc.Spawn(t.Context(), scheduled)
		_, _, _, _ = svc.Spawn(t.Context(), other)
	}
	if _, _, _, err := svc.Spawn(t.Context(), scheduled); spawnCode(err) != "AUTO_SPAWN_PAUSED" {
		t.Fatalf("scheduled start = %v, want paused", err)
	}
	fc.spawnErr = nil
	if _, _, _, err := svc.Spawn(t.Context(), manualStart); err != nil {
		t.Fatalf("manual start = %v", err)
	}
	if _, _, _, err := svc.Spawn(t.Context(), scheduled); err != nil {
		t.Fatalf("scheduled start after a manual success = %v, want it to run", err)
	}
	if _, _, _, err := svc.Spawn(t.Context(), other); spawnCode(err) != "AUTO_SPAWN_PAUSED" {
		t.Fatalf("other configuration = %v, want it still paused", err)
	}
}

// A manual start admitted under old settings must not end a pause earned
// under newer settings when it finishes late.
func TestAutoSpawnLateManualSuccessKeepsNewerPause(t *testing.T) {
	svc, st, fc, _ := newBreakerService(t)
	fc.spawnErr = fmt.Errorf("spawn: %w", sessionmanager.ErrRuntimeCreate)
	// An old-settings streak exists when the manual start is admitted, so the
	// manual attempt records it.
	_, _, _, _ = svc.Spawn(t.Context(), intakeStart)
	manual := openBreakerAttempt(t, svc, manualStart)
	if len(manual.clears) != 1 {
		t.Fatalf("manual attempt recorded %d streaks, want the old one", len(manual.clears))
	}
	project := st.projects["mer"]
	project.Config.AgentConfig.Mode = "changed"
	st.projects["mer"] = project
	for i := 0; i < autoSpawnFailureLimit; i++ {
		_, _, _, _ = svc.Spawn(t.Context(), intakeStart)
	}
	svc.settleAutoSpawn(manual, true, nil)
	if _, _, _, err := svc.Spawn(t.Context(), intakeStart); spawnCode(err) != "AUTO_SPAWN_PAUSED" {
		t.Fatalf("intake after a stale manual success = %v, want still paused", err)
	}
}

// A manual start in one project must not touch another project's pause, even
// when the two projects' settings differ.
func TestAutoSpawnManualStartKeepsOtherProjectsPauses(t *testing.T) {
	svc, st, fc, _ := newBreakerService(t)
	st.projects["other"] = domain.ProjectRecord{ID: "other", Config: domain.ProjectConfig{AgentConfig: domain.AgentConfig{Model: "other-model"}}}
	fc.spawnErr = fmt.Errorf("spawn: %w", sessionmanager.ErrRuntimeCreate)
	for i := 0; i < autoSpawnFailureLimit; i++ {
		_, _, _, _ = svc.Spawn(t.Context(), intakeStart)
	}
	elsewhere := manualStart
	elsewhere.ProjectID = "other"
	for _, err := range []error{fc.spawnErr, nil} {
		fc.spawnErr = err
		_, _, _, _ = svc.Spawn(t.Context(), elsewhere)
	}
	if _, _, _, err := svc.Spawn(t.Context(), intakeStart); spawnCode(err) != "AUTO_SPAWN_PAUSED" {
		t.Fatalf("intake after manual starts in another project = %v, want still paused", err)
	}
}

// Raw causes (git output, paths) never reach the pause; curated messages do.
func TestAutoSpawnPauseShowsOnlyReadableMessages(t *testing.T) {
	for _, tc := range []struct {
		failure error
		want    string
	}{
		{fmt.Errorf("spawn: %w: fatal: /Users/someone/repo is locked", sessionmanager.ErrWorkspaceCreate), "The agent could not be started (WORKSPACE_CREATE_FAILED)."},
		{context.DeadlineExceeded, "Session spawn timed out before the agent could start."},
		{fmt.Errorf("chat controller: persistent ACP host: %w", ports.ErrAgentAuthRequired), "The agent is installed but the project credential was rejected."},
		{fmt.Errorf("chat controller: %w: pi-acp is not installed", ports.ErrChatDriverUnavailable), "The agent's chat connector is not available: pi-acp is not installed."},
	} {
		svc, st, fc, _ := newBreakerService(t)
		fc.spawnErr = tc.failure
		for i := 0; i < autoSpawnFailureLimit; i++ {
			_, _, _, _ = svc.Spawn(t.Context(), intakeStart)
		}
		pauses := svc.AutoSpawnPauses(t.Context(), st.projects["mer"])
		if len(pauses) != 1 || pauses[0].Message != tc.want {
			t.Fatalf("pauses = %+v, want message %q", pauses, tc.want)
		}
	}
}

func TestAutoSpawnCancelledStartsNeverCount(t *testing.T) {
	svc, _, fc, attempts := newBreakerService(t)
	fc.spawnErr = context.Canceled
	for i := 0; i < 5; i++ {
		if _, _, _, err := svc.Spawn(t.Context(), intakeStart); spawnCode(err) == "AUTO_SPAWN_PAUSED" {
			t.Fatal("cancelled starts paused automatic starts")
		}
	}
	if *attempts != 5 {
		t.Fatalf("attempts = %d, want 5", *attempts)
	}
}

func TestAutoSpawnCooldownAllowsRecoveryWithoutSettingsChange(t *testing.T) {
	svc, st, fc, attempts := newBreakerService(t)
	now := time.Date(2026, 11, 11, 0, 0, 0, 0, time.UTC)
	svc.clock = stepClock(&now)
	fc.spawnErr = ports.ErrChatAuthRequired
	for i := 0; i < 3; i++ {
		_, _, _, _ = svc.Spawn(t.Context(), intakeStart)
	}
	_, _, _, err := svc.Spawn(t.Context(), intakeStart)
	if spawnCode(err) != "AUTO_SPAWN_PAUSED" {
		t.Fatalf("before cooldown = %v", err)
	}
	// Logging in changes neither the project settings nor the harness.
	fc.spawnErr = nil
	now = now.Add(30 * time.Minute)
	if pauses := svc.AutoSpawnPauses(t.Context(), st.projects["mer"]); len(pauses) != 0 {
		t.Fatalf("expired pauses = %+v", pauses)
	}
	if _, _, _, err := svc.Spawn(t.Context(), intakeStart); err != nil {
		t.Fatalf("probe after login = %v", err)
	}
	if *attempts != 4 {
		t.Fatalf("attempts = %d, want 4", *attempts)
	}
	if _, _, _, err := svc.Spawn(t.Context(), intakeStart); err != nil {
		t.Fatalf("after recovered probe = %v", err)
	}
}

func TestAutoSpawnCooldownAdmitsOnlyOneProbeAndRepauses(t *testing.T) {
	svc, _, fc, attempts := newBreakerService(t)
	now := time.Date(2026, 11, 11, 0, 0, 0, 0, time.UTC)
	svc.clock = stepClock(&now)
	fc.spawnErr = sessionmanager.ErrUnsupportedModel
	for i := 0; i < 3; i++ {
		_, _, _, _ = svc.Spawn(t.Context(), intakeStart)
	}
	now = now.Add(30 * time.Minute)
	_, _, _, err := svc.Spawn(t.Context(), intakeStart)
	if spawnCode(err) != "UNSUPPORTED_MODEL" || *attempts != 4 {
		t.Fatalf("probe = %v after %d attempts", err, *attempts)
	}
	for i := 0; i < 5; i++ {
		if _, _, _, err := svc.Spawn(t.Context(), intakeStart); spawnCode(err) != "AUTO_SPAWN_PAUSED" {
			t.Fatalf("after failed probe = %v", err)
		}
	}
	now = now.Add(30 * time.Minute)
	var admitted atomic.Int32
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Go(func() {
			if _, pause := svc.autoSpawns.begin(autoSpawnKey{project: "mer", model: "old-model", kind: domain.KindWorker, mode: domain.DefaultSessionMode}, autoSpawnSettings(domain.ProjectRecord{Config: domain.ProjectConfig{AgentConfig: domain.AgentConfig{Model: "old-model"}}}), true, now); pause == nil {
				admitted.Add(1)
			}
		})
	}
	wg.Wait()
	if admitted.Load() != 1 {
		t.Fatalf("concurrent probes = %d, want 1", admitted.Load())
	}
	// A slow probe remains the only probe even beyond another cooldown.
	key := autoSpawnKey{project: "mer", model: "old-model", kind: domain.KindWorker, mode: domain.DefaultSessionMode}
	settings := autoSpawnSettings(domain.ProjectRecord{Config: domain.ProjectConfig{AgentConfig: domain.AgentConfig{Model: "old-model"}}})
	if _, pause := svc.autoSpawns.begin(key, settings, true, now.Add(time.Hour)); pause == nil {
		t.Fatal("an in-flight probe admitted another automatic start")
	}
}

func TestAutoSpawnConfigurationsAreIsolated(t *testing.T) {
	svc, st, fc, _ := newBreakerService(t)
	bad := intakeStart
	bad.Harness = domain.HarnessClaudeCode
	bad.AgentConfig.Model = "invalid"
	bad.AgentConfig.Effort = "max"
	fc.spawnErr = sessionmanager.ErrUnsupportedModel
	for i := 0; i < 3; i++ {
		_, _, _, _ = svc.Spawn(t.Context(), bad)
	}
	good := bad
	good.AgentConfig.Model = "working"
	fc.spawnErr = nil
	if _, _, _, err := svc.Spawn(t.Context(), good); err != nil {
		t.Fatal(err)
	}
	manual := good
	manual.CreatedBy = domain.SessionCreatedByUser
	if _, _, _, err := svc.Spawn(t.Context(), manual); err != nil {
		t.Fatal(err)
	}
	if _, _, _, err := svc.Spawn(t.Context(), bad); spawnCode(err) != "AUTO_SPAWN_PAUSED" {
		t.Fatalf("bad config lost pause: %v", err)
	}
	otherEffort := bad
	otherEffort.AgentConfig.Effort = "high"
	if _, _, _, err := svc.Spawn(t.Context(), otherEffort); err != nil {
		t.Fatal(err)
	}
	pauses := svc.AutoSpawnPauses(t.Context(), st.projects["mer"])
	if len(pauses) != 1 || pauses[0].Model != "invalid" || pauses[0].Effort != "max" {
		t.Fatalf("pause summaries = %+v", pauses)
	}
}

func TestAutoSpawnStaleAsyncOutcomesCannotAffectNewGeneration(t *testing.T) {
	for _, ready := range []bool{false, true} {
		t.Run(fmt.Sprint(ready), func(t *testing.T) {
			svc, st, _, _ := newBreakerService(t)
			old := []*autoSpawnAttempt{openBreakerAttempt(t, svc, intakeStart), openBreakerAttempt(t, svc, intakeStart), openBreakerAttempt(t, svc, intakeStart)}
			project := st.projects["mer"]
			project.Config.AgentConfig.Mode = "repaired"
			st.projects["mer"] = project
			for i := 0; i < 3; i++ {
				svc.settleAutoSpawn(openBreakerAttempt(t, svc, intakeStart), false, sessionmanager.ErrUnsupportedModel)
			}
			for _, attempt := range old {
				svc.settleAutoSpawn(attempt, ready, ports.ErrUnsupportedEffort)
			}
			pauses := svc.AutoSpawnPauses(t.Context(), project)
			if len(pauses) != 1 || pauses[0].Failures != 3 || pauses[0].ErrorCode != "UNSUPPORTED_MODEL" {
				t.Fatalf("stale outcome changed current pause: %+v", pauses)
			}
		})
	}
}

func TestAutomationAttributedAsyncProbeSettlesWithoutRunID(t *testing.T) {
	svc, cmd, _, _, _ := newAsyncSpawnService(t)
	cfg := ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindOrchestrator, Harness: domain.HarnessClaudeCode, CreatedBy: domain.SessionCreatedByAutomation}
	for i := 0; i < 3; i++ {
		sess, _, _, err := svc.Spawn(t.Context(), cfg)
		if err != nil {
			t.Fatal(err)
		}
		cmd.observer(context.Background(), sess.SessionRecord, domain.SessionProvisionFailed, sessionmanager.ErrUnsupportedModel)
	}
	cmd.clock.advance(30 * time.Minute)
	sess, _, _, err := svc.Spawn(t.Context(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	cmd.observer(context.Background(), sess.SessionRecord, domain.SessionProvisionFailed, sessionmanager.ErrUnsupportedModel)
	cmd.clock.advance(30 * time.Minute)
	if _, _, _, err := svc.Spawn(t.Context(), cfg); err != nil {
		t.Fatalf("failed async probe remained reserved: %v", err)
	}
}

func TestAutoSpawnManualFailuresDoNotRetainNewConfigurations(t *testing.T) {
	svc, _, fc, _ := newBreakerService(t)
	fc.spawnErr = fmt.Errorf("spawn: %w", sessionmanager.ErrUnsupportedModel)
	for i := 0; i < 50; i++ {
		cfg := manualStart
		cfg.AgentConfig.Model = fmt.Sprintf("manual-model-%d", i)
		if _, _, _, err := svc.Spawn(t.Context(), cfg); err == nil {
			t.Fatal("expected manual failure")
		}
	}
	if got := len(svc.autoSpawns.streaks); got != 0 {
		t.Fatalf("retained %d manual configurations, want zero", got)
	}
	for i := 0; i < 3; i++ {
		_, _, _, _ = svc.Spawn(t.Context(), intakeStart)
	}
	if got := len(svc.autoSpawns.streaks); got != 1 {
		t.Fatalf("automatic streaks = %d, want one", got)
	}
	_, _, _, _ = svc.Spawn(t.Context(), manualStart)
	if _, _, _, err := svc.Spawn(t.Context(), intakeStart); spawnCode(err) != "AUTO_SPAWN_PAUSED" {
		t.Fatalf("manual failure changed existing pause: %v", err)
	}
	fc.spawnErr = nil
	if _, _, _, err := svc.Spawn(t.Context(), manualStart); err != nil {
		t.Fatal(err)
	}
	if got := len(svc.autoSpawns.streaks); got != 0 {
		t.Fatalf("manual success retained matching pause: %d", got)
	}
}

// An automation's Run now is a manual start: a paused launch configuration
// does not refuse it, and its failures do not count toward the pause.
func TestAutoSpawnRunNowIsManual(t *testing.T) {
	svc, _, fc, attempts := newBreakerService(t)
	runID := domain.AutomationRunID("run-1")
	scheduled := ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindWorker, AutomationRunID: &runID, AutomationID: "automation-1"}
	runNow := scheduled
	runNow.ManualStart = true

	fc.spawnErr = fmt.Errorf("spawn: %w", sessionmanager.ErrRuntimeCreate)
	for i := 0; i < autoSpawnFailureLimit+2; i++ {
		if _, _, _, err := svc.Spawn(t.Context(), runNow); spawnCode(err) == "AUTO_SPAWN_PAUSED" {
			t.Fatalf("Run now attempt %d was refused by the automatic-start pause", i+1)
		}
	}
	if *attempts != autoSpawnFailureLimit+2 {
		t.Fatalf("attempts = %d, want every Run now start attempted", *attempts)
	}
	if pauses := svc.AutoSpawnPauses(t.Context(), domain.ProjectRecord{ID: "mer", Config: domain.ProjectConfig{AgentConfig: domain.AgentConfig{Model: "old-model"}}}); len(pauses) != 0 {
		t.Fatalf("pauses after failed Run now starts = %+v, want none", pauses)
	}

	for i := 0; i < autoSpawnFailureLimit; i++ {
		_, _, _, _ = svc.Spawn(t.Context(), scheduled)
	}
	if _, _, _, err := svc.Spawn(t.Context(), scheduled); spawnCode(err) != "AUTO_SPAWN_PAUSED" {
		t.Fatalf("scheduled start = %v, want paused", err)
	}
	before := *attempts
	if _, _, _, err := svc.Spawn(t.Context(), runNow); spawnCode(err) == "AUTO_SPAWN_PAUSED" || *attempts != before+1 {
		t.Fatalf("Run now while paused = %v after %d new attempts, want it attempted", err, *attempts-before)
	}
	fc.spawnErr = nil
	if _, _, _, err := svc.Spawn(t.Context(), runNow); err != nil {
		t.Fatalf("Run now = %v", err)
	}
	if _, _, _, err := svc.Spawn(t.Context(), scheduled); err != nil {
		t.Fatalf("scheduled start after a Run now success = %v, want the pause ended", err)
	}
}

var agentStart = ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindWorker, ParentSessionID: "mer-orchestrator"}

func TestAgentSpawnPausesAfterThreeIdenticalLaunchFailures(t *testing.T) {
	svc, st, fc, attempts := newBreakerService(t)
	fc.spawnErr = fmt.Errorf("spawn: %w", sessionmanager.ErrUnsupportedModel)
	for i := 0; i < autoSpawnFailureLimit; i++ {
		if _, _, _, err := svc.Spawn(t.Context(), agentStart); spawnCode(err) != "UNSUPPORTED_MODEL" {
			t.Fatalf("agent attempt %d = %v, want UNSUPPORTED_MODEL", i+1, err)
		}
	}
	_, _, _, err := svc.Spawn(t.Context(), agentStart)
	if spawnCode(err) != "AUTO_SPAWN_PAUSED" || *attempts != autoSpawnFailureLimit {
		t.Fatalf("fourth agent spawn = %v after %d attempts, want AUTO_SPAWN_PAUSED without a new attempt", err, *attempts)
	}
	if !strings.Contains(err.Error(), "Do not retry") {
		t.Fatalf("agent pause reason = %q, want it to tell the agent not to retry", err.Error())
	}
	if pauses := svc.AutoSpawnPauses(t.Context(), st.projects["mer"]); len(pauses) != 1 || pauses[0].ErrorCode != "UNSUPPORTED_MODEL" {
		t.Fatalf("pauses = %+v, want the agent pause listed", pauses)
	}
	// Intake keeps its own streak, and a person is never paused.
	if _, _, _, err := svc.Spawn(t.Context(), intakeStart); spawnCode(err) == "AUTO_SPAWN_PAUSED" {
		t.Fatal("an agent's pause stopped tracker intake")
	}
	fc.spawnErr = nil
	if _, _, _, err := svc.Spawn(t.Context(), manualStart); err != nil {
		t.Fatalf("manual start = %v, want it to run while agent spawns are paused", err)
	}
	if _, _, _, err := svc.Spawn(t.Context(), agentStart); err != nil {
		t.Fatalf("agent spawn after a manual success = %v, want the pause ended", err)
	}
}

func TestAgentSpawnTaskFailuresNeverPause(t *testing.T) {
	svc, _, fc, attempts := newBreakerService(t)
	fc.spawnErr = fmt.Errorf("spawn: %w", sessionmanager.ErrWorkspaceCreate)
	for i := 0; i < autoSpawnFailureLimit+2; i++ {
		if _, _, _, err := svc.Spawn(t.Context(), agentStart); spawnCode(err) == "AUTO_SPAWN_PAUSED" {
			t.Fatalf("agent attempt %d was paused for a task failure", i+1)
		}
	}
	if *attempts != autoSpawnFailureLimit+2 {
		t.Fatalf("attempts = %d, want every agent spawn attempted", *attempts)
	}
	// A task failure between launch failures ends the streak.
	for _, failure := range []error{sessionmanager.ErrUnsupportedModel, sessionmanager.ErrUnsupportedModel, sessionmanager.ErrWorkspaceCreate, sessionmanager.ErrUnsupportedModel, sessionmanager.ErrUnsupportedModel} {
		fc.spawnErr = fmt.Errorf("spawn: %w", failure)
		if _, _, _, err := svc.Spawn(t.Context(), agentStart); spawnCode(err) == "AUTO_SPAWN_PAUSED" {
			t.Fatal("launch failures split by a task failure paused the agent")
		}
	}
}

func TestAgentSpawnFailuresMustFallWithinTheWindow(t *testing.T) {
	svc, _, fc, _ := newBreakerService(t)
	now := time.Date(2026, 11, 11, 0, 0, 0, 0, time.UTC)
	svc.clock = func() time.Time { return now }
	fc.spawnErr = fmt.Errorf("spawn: %w", sessionmanager.ErrUnsupportedModel)
	// Failures 9 minutes apart: no ten-minute span holds three of them.
	for i := 0; i < autoSpawnFailureLimit+2; i++ {
		if _, _, _, err := svc.Spawn(t.Context(), agentStart); spawnCode(err) == "AUTO_SPAWN_PAUSED" {
			t.Fatalf("agent attempt %d was paused, want failures spread past the window to start over", i+1)
		}
		now = now.Add(9 * time.Minute)
	}
}

func TestOnlyAgentWorkerSpawnsJoinTheAgentPause(t *testing.T) {
	if !agentSpawn(agentStart) {
		t.Fatal("an agent's worker spawn is not paused on launch failures")
	}
	for name, cfg := range map[string]ports.SpawnConfig{
		"subagent": {ProjectID: "mer", Kind: domain.KindSubagent, ParentSessionID: "mer-1"},
		"manual":   manualStart,
		"intake":   intakeStart,
	} {
		if agentSpawn(cfg) {
			t.Fatalf("%s spawn joined the agent pause", name)
		}
	}
}

type hostFailure struct{ err error }

func (e hostFailure) Error() string        { return e.err.Error() }
func (e hostFailure) Unwrap() error        { return e.err }
func (e hostFailure) FailureCause() string { return "host_failed" }

func TestAgentSpawnChatDriverPauseKeepsTerminalAndHostFailuresOut(t *testing.T) {
	svc, _, fc, _ := newBreakerService(t)
	chatStart, tuiStart := agentStart, agentStart
	chatStart.RequestedMode, tuiStart.RequestedMode = domain.SessionModeChat, domain.SessionModeTUI
	fc.spawnErr = fmt.Errorf("chat controller: %w", hostFailure{fmt.Errorf("%w: chat host workdir missing", ports.ErrChatDriverUnavailable)})
	for i := 0; i < autoSpawnFailureLimit+1; i++ {
		if _, _, _, err := svc.Spawn(t.Context(), chatStart); spawnCode(err) == "AUTO_SPAWN_PAUSED" {
			t.Fatalf("attempt %d was paused for this session's own chat host failure", i+1)
		}
	}
	fc.spawnErr = fmt.Errorf("chat controller: %w: pi-acp is not installed", ports.ErrChatDriverUnavailable)
	for i := 0; i < autoSpawnFailureLimit; i++ {
		if _, _, _, err := svc.Spawn(t.Context(), chatStart); spawnCode(err) != "CHAT_DRIVER_UNAVAILABLE" {
			t.Fatalf("connector attempt %d = %v, want CHAT_DRIVER_UNAVAILABLE", i+1, err)
		}
	}
	if _, _, _, err := svc.Spawn(t.Context(), chatStart); spawnCode(err) != "AUTO_SPAWN_PAUSED" {
		t.Fatalf("Chat spawn after three connector failures = %v, want AUTO_SPAWN_PAUSED", err)
	}
	if _, _, _, err := svc.Spawn(t.Context(), tuiStart); spawnCode(err) == "AUTO_SPAWN_PAUSED" {
		t.Fatal("Chat connector failures paused a Terminal spawn")
	}
}

type chatDefaultCommander struct {
	*fakeCommander
	v2 bool
}

func (c chatDefaultCommander) ChatOnlyOrchestrator(_ context.Context, kind domain.SessionKind) bool {
	return c.v2 && kind == domain.KindOrchestrator
}

func (chatDefaultCommander) ResolveSessionMode(_ context.Context, _ domain.SessionKind, requested domain.SessionMode) domain.SessionMode {
	if requested.Valid() {
		return requested
	}
	return domain.SessionModeChat
}

func TestChatPauseLetsDefaultChatStartsFallBackToTerminal(t *testing.T) {
	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer", Config: domain.ProjectConfig{AgentConfig: domain.AgentConfig{Model: "old-model"}}}
	fc := &fakeCommander{}
	svc := NewWithDeps(Deps{Manager: chatDefaultCommander{fakeCommander: fc}, Store: st})
	now := time.Date(2026, 11, 11, 0, 0, 0, 0, time.UTC)
	svc.clock = stepClock(&now)
	explicitChat, defaultStart := agentStart, agentStart
	explicitChat.RequestedMode = domain.SessionModeChat
	fc.spawnErr = fmt.Errorf("chat controller: %w: pi-acp is not installed", ports.ErrChatDriverUnavailable)
	for i := 0; i < autoSpawnFailureLimit; i++ {
		_, _, _, _ = svc.Spawn(t.Context(), explicitChat)
	}
	fc.spawnErr = nil
	if _, _, _, err := svc.Spawn(t.Context(), defaultStart); err != nil {
		t.Fatalf("default-mode start under a Chat pause = %v, want it admitted to fall back to Terminal", err)
	}
	if _, _, _, err := svc.Spawn(t.Context(), explicitChat); spawnCode(err) != "AUTO_SPAWN_PAUSED" {
		t.Fatalf("explicit Chat start after the fallback = %v, want still paused", err)
	}
	// Admitted past the Chat pause, a default-mode start still counts.
	fc.spawnErr = fmt.Errorf("spawn: %w", ports.ErrAgentBinaryNotFound)
	for i := 0; i < autoSpawnFailureLimit; i++ {
		if _, _, _, err := svc.Spawn(t.Context(), defaultStart); spawnCode(err) == "AUTO_SPAWN_PAUSED" {
			t.Fatalf("default-mode attempt %d was paused before its own limit", i+1)
		}
	}
	if _, _, _, err := svc.Spawn(t.Context(), defaultStart); spawnCode(err) != "AUTO_SPAWN_PAUSED" {
		t.Fatalf("default-mode start after three missing-agent failures = %v, want AUTO_SPAWN_PAUSED", err)
	}
}

func TestDefaultChatFallbackCountsAndRecoversAsTerminal(t *testing.T) {
	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer", Config: domain.ProjectConfig{AgentConfig: domain.AgentConfig{Model: "old-model"}}}
	fc := &fakeCommander{spawnHook: func(ctx context.Context) {
		sessionmanager.NoteSpawnLaunch(ctx, domain.SessionModeTUI, false)
	}}
	svc := NewWithDeps(Deps{Manager: chatDefaultCommander{fakeCommander: fc}, Store: st})
	now := time.Date(2026, 11, 11, 0, 0, 0, 0, time.UTC)
	svc.clock = stepClock(&now)
	terminal := manualStart
	terminal.RequestedMode = domain.SessionModeTUI
	fc.spawnErr = fmt.Errorf("spawn: %w: tmux required but not in PATH", ports.ErrRuntimePrerequisite)
	for i := 0; i < autoSpawnFailureLimit; i++ {
		_, _, _, _ = svc.Spawn(t.Context(), intakeStart)
	}
	if _, _, _, err := svc.Spawn(t.Context(), intakeStart); spawnCode(err) != "AUTO_SPAWN_PAUSED" {
		t.Fatalf("intake after three Terminal fallback failures = %v, want AUTO_SPAWN_PAUSED", err)
	}
	fc.spawnErr = nil
	if _, _, _, err := svc.Spawn(t.Context(), terminal); err != nil {
		t.Fatalf("manual Terminal start = %v", err)
	}
	if _, _, _, err := svc.Spawn(t.Context(), intakeStart); err != nil {
		t.Fatalf("intake after a manual Terminal success = %v, want the fallback's pause ended", err)
	}
}

func TestKnownFallbackLaunchesTerminalUntilChatIsRetried(t *testing.T) {
	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer", Config: domain.ProjectConfig{AgentConfig: domain.AgentConfig{Model: "old-model"}}}
	launched := domain.SessionModeTUI
	fc := &fakeCommander{}
	fc.spawnHook = func(ctx context.Context) { sessionmanager.NoteSpawnLaunch(ctx, launched, false) }
	svc := NewWithDeps(Deps{Manager: chatDefaultCommander{fakeCommander: fc}, Store: st})
	now := time.Date(2026, 11, 11, 0, 0, 0, 0, time.UTC)
	svc.clock = stepClock(&now)
	if _, _, _, err := svc.Spawn(t.Context(), intakeStart); err != nil || fc.spawnedCfg.RequestedMode != "" {
		t.Fatalf("first default start = %v with mode %q, want it left to the manager", err, fc.spawnedCfg.RequestedMode)
	}
	if _, _, _, err := svc.Spawn(t.Context(), intakeStart); err != nil || fc.spawnedCfg.RequestedMode != domain.SessionModeTUI {
		t.Fatalf("start after a fallback = %v with mode %q, want it launched in Terminal", err, fc.spawnedCfg.RequestedMode)
	}
	now = now.Add(autoSpawnCooldown)
	launched = domain.SessionModeChat
	if _, _, _, err := svc.Spawn(t.Context(), intakeStart); err != nil || fc.spawnedCfg.RequestedMode != "" {
		t.Fatalf("start after the cooldown = %v with mode %q, want Chat tried again", err, fc.spawnedCfg.RequestedMode)
	}
	if _, _, _, err := svc.Spawn(t.Context(), intakeStart); err != nil || fc.spawnedCfg.RequestedMode != "" {
		t.Fatalf("start after a Chat launch = %v with mode %q, want it left to the manager", err, fc.spawnedCfg.RequestedMode)
	}
}

func TestStaleFallbackOutcomeKeepsANewerTerminalPause(t *testing.T) {
	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer", Config: domain.ProjectConfig{AgentConfig: domain.AgentConfig{Model: "old-model"}}}
	fc := &fakeCommander{}
	svc := NewWithDeps(Deps{Manager: chatDefaultCommander{fakeCommander: fc}, Store: st})
	now := time.Date(2026, 11, 11, 0, 0, 0, 0, time.UTC)
	svc.clock = stepClock(&now)
	old := openBreakerAttempt(t, svc, intakeStart)
	ctx, trace := sessionmanager.WithSpawnTrace(t.Context())
	sessionmanager.NoteSpawnLaunch(ctx, domain.SessionModeTUI, false)
	old.trace = trace

	project := st.projects["mer"]
	project.Config.Orchestrator.Harness = domain.HarnessCodex
	st.projects["mer"] = project
	terminal := intakeStart
	terminal.RequestedMode = domain.SessionModeTUI
	fc.spawnErr = fmt.Errorf("spawn: %w: tmux required but not in PATH", ports.ErrRuntimePrerequisite)
	for i := 0; i < autoSpawnFailureLimit; i++ {
		_, _, _, _ = svc.Spawn(t.Context(), terminal)
	}
	svc.settleAutoSpawn(old, true, nil)
	if _, _, _, err := svc.Spawn(t.Context(), terminal); spawnCode(err) != "AUTO_SPAWN_PAUSED" {
		t.Fatalf("Terminal start after a stale fallback success = %v, want the newer pause kept", err)
	}
}

func TestFallbackAdmissionKeepsATerminalPauseOfOtherSettings(t *testing.T) {
	now := time.Date(2026, 11, 11, 0, 0, 0, 0, time.UTC)
	for _, automatic := range []bool{true, false} {
		var b autoSpawnBreaker
		chat := autoSpawnKey{project: "mer", harness: domain.HarnessCodex, kind: domain.KindWorker, mode: domain.SessionModeChat}
		terminal := chat
		terminal.mode = domain.SessionModeTUI
		stale, _ := b.begin(chat, "old", automatic, now)
		for i := 0; i < autoSpawnFailureLimit; i++ {
			newer, _ := b.begin(terminal, "new", true, now)
			now = now.Add(autoSpawnFailureSpacing)
			b.finish(newer, "RUNTIME_PREREQUISITE", "", now)
		}
		stale.implicit = true
		b.pinFallback(stale)
		b.relaunch(stale, domain.SessionModeTUI, now)
		b.finish(stale, "", "", now)
		if _, pause := b.begin(terminal, "new", true, now); pause == nil {
			t.Fatalf("automatic=%v: a start admitted under old settings ended the newer Terminal pause", automatic)
		}
		if b.fallsBack(chat, "new", now) {
			t.Fatalf("automatic=%v: a fallback under old settings still skips Chat", automatic)
		}
	}
}

func TestChatPauseKeepsV2OrchestratorsInChat(t *testing.T) {
	for _, v2 := range []bool{false, true} {
		st := newFakeStore()
		st.projects["mer"] = domain.ProjectRecord{ID: "mer", Config: domain.ProjectConfig{AgentConfig: domain.AgentConfig{Model: "old-model"}}}
		fc := &fakeCommander{}
		svc := NewWithDeps(Deps{Manager: chatDefaultCommander{fakeCommander: fc, v2: v2}, Store: st})
		now := time.Date(2026, 11, 11, 0, 0, 0, 0, time.UTC)
		svc.clock = stepClock(&now)
		explicitChat, defaultStart := agentStart, agentStart
		explicitChat.Kind, defaultStart.Kind = domain.KindOrchestrator, domain.KindOrchestrator
		explicitChat.RequestedMode = domain.SessionModeChat
		fc.spawnErr = fmt.Errorf("chat controller: %w: pi-acp is not installed", ports.ErrChatDriverUnavailable)
		for i := 0; i < autoSpawnFailureLimit; i++ {
			_, _, _, _ = svc.Spawn(t.Context(), explicitChat)
		}
		fc.spawnErr = nil
		_, _, _, err := svc.Spawn(t.Context(), defaultStart)
		if paused := spawnCode(err) == "AUTO_SPAWN_PAUSED"; paused != v2 {
			t.Fatalf("v2=%v default-mode orchestrator start under a Chat pause = %v, want paused only for V2", v2, err)
		}
	}
}

func TestChatOnlyHarnessPauseEndsOnAManualChatSuccess(t *testing.T) {
	svc, _, fc, _ := newBreakerService(t)
	intake, manual := intakeStart, manualStart
	intake.Harness, manual.Harness = domain.HarnessDockerAgent, domain.HarnessDockerAgent
	manual.RequestedMode = domain.SessionModeChat
	fc.spawnErr = fmt.Errorf("spawn: %w", sessionmanager.ErrUnsupportedModel)
	for i := 0; i < autoSpawnFailureLimit; i++ {
		_, _, _, _ = svc.Spawn(t.Context(), intake)
	}
	if _, _, _, err := svc.Spawn(t.Context(), intake); spawnCode(err) != "AUTO_SPAWN_PAUSED" {
		t.Fatalf("intake after three failures = %v, want AUTO_SPAWN_PAUSED", err)
	}
	fc.spawnErr = nil
	if _, _, _, err := svc.Spawn(t.Context(), manual); err != nil {
		t.Fatalf("manual Chat start = %v", err)
	}
	if _, _, _, err := svc.Spawn(t.Context(), intake); err != nil {
		t.Fatalf("intake after a manual Chat success = %v, want the pause ended", err)
	}
}
