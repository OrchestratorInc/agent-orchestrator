package session

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

func TestDelegateTaskSpawnsWorkerAndRefinesTitleThroughBackgroundHarness(t *testing.T) {
	tests := []struct {
		name      string
		agent     domain.AgentHarness
		model     string
		effort    string
		mode      domain.SessionMode
		wantAgent domain.AgentHarness
	}{
		{name: "project default"},
		{name: "requested agent model and mode", agent: domain.HarnessCursor, model: "  sonnet-custom  ", effort: " high ", mode: domain.SessionModeChat, wantAgent: domain.HarnessCursor},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			var effort *string
			if tt.effort != "" {
				effort = &tt.effort
			}
			st := newFakeStore()
			st.projects["ao"] = domain.ProjectRecord{ID: "ao", Kind: domain.ProjectKindScratch}
			cmd := &fakeCommander{backgroundResult: "Fix renderer"}
			cmd.spawnFunc = func(cfg ports.SpawnConfig) domain.SessionRecord {
				rec := domain.SessionRecord{
					ID: "mer-9", ProjectID: cfg.ProjectID, Kind: cfg.Kind, Harness: cfg.Harness,
					DisplayName: cfg.DisplayName,
				}
				st.sessions[rec.ID] = rec
				return rec
			}
			svc := &Service{store: st, manager: cmd, runBackground: runInline}
			brief := "  Fix the renderer\nwithout changing the API.  "

			out, err := svc.DelegateTask(context.Background(), DelegateTaskInput{
				ProjectID: "ao", Brief: brief, RequestedAgent: tt.agent, Model: tt.model,
				Effort: effort, RequestedMode: tt.mode, TaskPreparation: "prep-token",
			})
			if err != nil {
				t.Fatalf("DelegateTask: %v", err)
			}
			if out.WorkerID != "mer-9" || out.OrchestratorID != "" || out.Session == nil || out.Session.ID != "mer-9" {
				t.Fatalf("out = %#v, want worker mer-9 with session", out)
			}
			if !cmd.spawned || cmd.spawnedCfg.ProjectID != "ao" || cmd.spawnedCfg.Kind != domain.KindWorker || cmd.spawnedCfg.Harness != tt.wantAgent || cmd.spawnedCfg.Prompt != brief || cmd.spawnedCfg.DisplayName != "Fix the renderer without changing the API." {
				t.Fatalf("spawn cfg = %#v", cmd.spawnedCfg)
			}
			if cmd.spawnedCfg.AgentConfig.Model != strings.TrimSpace(tt.model) || cmd.spawnedCfg.AgentConfig.Effort != strings.TrimSpace(tt.effort) {
				t.Fatalf("spawn tuning = %#v", cmd.spawnedCfg.AgentConfig)
			}
			if cmd.spawnedCfg.EffortOverride != (effort != nil) || cmd.spawnedCfg.RequestedMode != tt.mode {
				t.Fatalf("spawn tuning presence/mode = %#v/%q", cmd.spawnedCfg, cmd.spawnedCfg.RequestedMode)
			}
			if len(cmd.backgroundCalls) != 1 {
				t.Fatalf("background calls = %#v, want one", cmd.backgroundCalls)
			}
			if cmd.spawnedCfg.TaskPreparation != "prep-token" {
				t.Fatalf("task preparation = %q", cmd.spawnedCfg.TaskPreparation)
			}
			call := cmd.backgroundCalls[0]
			if call.id != "mer-9" || call.prompt != brief || call.systemPrompt != delegatedTaskTitleSystemPrompt {
				t.Fatalf("background call = %#v", call)
			}
			if len(cmd.sent) != 0 || len(cmd.resumed) != 0 || cmd.spawnCalls != 1 {
				t.Fatalf("title refinement touched a session: sent=%#v resumed=%#v spawns=%d", cmd.sent, cmd.resumed, cmd.spawnCalls)
			}
			if got := st.sessions["mer-9"].DisplayName; got != "Fix renderer" {
				t.Fatalf("display name = %q, want generated title", got)
			}
		})
	}
}

func TestDelegateTaskClientRequestReplaysAndConflictsBeforeSpawn(t *testing.T) {
	st := newFakeStore()
	st.sessions["ao-1"] = domain.SessionRecord{ID: "ao-1", ProjectID: "ao", Kind: domain.KindWorker, ClientRequestID: "draft-1", ClientRequestHash: "v1:original", ClientRequestCommitted: true}
	cmd := &fakeCommander{}
	svc := &Service{store: st, manager: cmd}
	input := DelegateTaskInput{ProjectID: "ao", Brief: "Fix it", ClientRequestID: "draft-1", ClientRequestHash: "v1:original"}
	out, err := svc.DelegateTask(context.Background(), input)
	if err != nil || out.WorkerID != "ao-1" || cmd.spawnCalls != 0 {
		t.Fatalf("replay = %+v, spawnCalls=%d, err=%v", out, cmd.spawnCalls, err)
	}
	input.ClientRequestHash = "v1:changed"
	_, err = svc.DelegateTask(context.Background(), input)
	var apiError *apierr.Error
	if !errors.As(err, &apiError) || apiError.Kind != apierr.KindConflict || apiError.Code != "CLIENT_REQUEST_CONFLICT" || cmd.spawnCalls != 0 {
		t.Fatalf("changed payload: spawnCalls=%d, err=%v", cmd.spawnCalls, err)
	}
	rec := st.sessions["ao-1"]
	rec.ClientRequestCommitted = false
	st.sessions["ao-1"] = rec
	input.ClientRequestHash = "v1:original"
	_, err = svc.DelegateTask(context.Background(), input)
	if !errors.As(err, &apiError) || apiError.Code != "CLIENT_REQUEST_INCOMPLETE" || cmd.spawnCalls != 0 {
		t.Fatalf("incomplete retry: spawnCalls=%d, err=%v", cmd.spawnCalls, err)
	}
}

func TestDelegateTaskNamesGitWorkspaceDuringSpawn(t *testing.T) {
	st := newFakeStore()
	st.projects["ao"] = domain.ProjectRecord{ID: "ao"}
	cmd := &fakeCommander{}
	_, err := (&Service{store: st, manager: cmd}).DelegateTask(context.Background(), DelegateTaskInput{ProjectID: "ao", Brief: "Fix login redirect"})
	if err != nil {
		t.Fatal(err)
	}
	if !cmd.spawnedCfg.NameFromPrompt || len(cmd.backgroundCalls) != 0 {
		t.Fatal("Git task must use one provisioning-time naming call")
	}
}

func TestDelegateTaskUsesConfirmedBranchWithoutRenaming(t *testing.T) {
	st := newFakeStore()
	st.projects["ao"] = domain.ProjectRecord{ID: "ao", Path: newWorkspaceRepo(t)}
	cmd := &fakeCommander{}
	_, err := (&Service{store: st, manager: cmd}).DelegateTask(context.Background(), DelegateTaskInput{ProjectID: "ao", Brief: "Fix login redirect", Branch: "ao/new-login-fix"})
	if err != nil {
		t.Fatal(err)
	}
	if cmd.spawnedCfg.Branch != "ao/new-login-fix" || cmd.spawnedCfg.NameFromPrompt || !cmd.spawnedCfg.RequireNewBranch {
		t.Fatalf("spawn config branch = %q, name from prompt = %v, require new = %v", cmd.spawnedCfg.Branch, cmd.spawnedCfg.NameFromPrompt, cmd.spawnedCfg.RequireNewBranch)
	}
}

func TestDelegateTaskRejectsExistingExplicitBranchBeforeSpawn(t *testing.T) {
	repo := newWorkspaceRepo(t)
	runGit(t, repo, "branch", "fix/login")
	st := newFakeStore()
	st.projects["ao"] = domain.ProjectRecord{ID: "ao", Path: repo}
	cmd := &fakeCommander{}
	for _, preparation := range []domain.TaskPreparationToken{"", "prepared"} {
		_, err := (&Service{store: st, manager: cmd}).DelegateTask(context.Background(), DelegateTaskInput{ProjectID: "ao", Branch: "fix/login", TaskPreparation: preparation})
		var apiError *apierr.Error
		if !errors.As(err, &apiError) || apiError.Code != "BRANCH_ALREADY_EXISTS" || cmd.spawnCalls != 0 {
			t.Fatalf("preparation %q: spawnCalls=%d, err=%v", preparation, cmd.spawnCalls, err)
		}
	}
}

func TestDelegateTaskEmitsSpawnTelemetryOnce(t *testing.T) {
	st := newFakeStore()
	st.projects["ao"] = domain.ProjectRecord{ID: "ao"}
	st.sessions["ao-1"] = domain.SessionRecord{ID: "ao-1", ProjectID: "ao", Kind: domain.KindWorker, ClientRequestID: "draft-1", ClientRequestHash: "v1", ClientRequestCommitted: true}
	sink := &fakeTelemetrySink{}
	cmd := &fakeCommander{}
	cmd.spawnFunc = func(cfg ports.SpawnConfig) domain.SessionRecord {
		return domain.SessionRecord{ID: "ao-2", ProjectID: cfg.ProjectID, Kind: cfg.Kind, Harness: domain.HarnessCodex}
	}
	svc := NewWithDeps(Deps{Manager: cmd, Store: st, Telemetry: sink})

	if _, err := svc.DelegateTask(context.Background(), DelegateTaskInput{ProjectID: "ao", ClientRequestID: "draft-1", ClientRequestHash: "v1"}); err != nil {
		t.Fatalf("replay: %v", err)
	}
	if len(sink.events) != 0 {
		t.Fatalf("replay events = %#v, want none", sink.events)
	}
	if _, err := svc.DelegateTask(context.Background(), DelegateTaskInput{ProjectID: "ao", TaskPreparation: "prep-token"}); err != nil {
		t.Fatalf("DelegateTask: %v", err)
	}
	if len(sink.events) != 1 {
		t.Fatalf("events = %#v, want one spawned", sink.events)
	}
	ev := sink.events[0]
	if ev.Name != "ao.sessions.spawned" || ev.SessionID == nil || *ev.SessionID != "ao-2" || ev.Payload["kind"] != "worker" || ev.Payload["harness"] != "codex" {
		t.Fatalf("spawned event = %#v", ev)
	}

	sink.events = nil
	cmd.spawnErr = errors.New("boom")
	if _, err := svc.DelegateTask(context.Background(), DelegateTaskInput{ProjectID: "ao", RequestedAgent: domain.HarnessCodex}); err == nil {
		t.Fatal("DelegateTask should fail")
	}
	if len(sink.events) != 1 || sink.events[0].Name != "ao.sessions.spawn_failed" || sink.events[0].Payload["harness"] != "codex" {
		t.Fatalf("events = %#v, want one spawn_failed", sink.events)
	}
}

func TestDelegateTaskEmitsFirstSessionOnboarding(t *testing.T) {
	st := newFakeStore()
	st.projects["ao"] = domain.ProjectRecord{ID: "ao"}
	st.sessions["ao-1"] = domain.SessionRecord{ID: "ao-1", ProjectID: "ao", Kind: domain.KindWorker, IsTaskPreparation: true}
	sink := &fakeTelemetrySink{}
	svc := NewWithDeps(Deps{Manager: &fakeCommander{}, Store: st, Telemetry: sink})

	if _, err := svc.DelegateTask(context.Background(), DelegateTaskInput{ProjectID: "ao", TaskPreparation: "ao-1"}); err != nil {
		t.Fatalf("DelegateTask: %v", err)
	}
	if len(sink.events) != 2 || sink.events[0].Name != "ao.sessions.spawned" || sink.events[1].Name != "ao.sessions.first_spawned" {
		t.Fatalf("events = %#v, want spawned + first_session", sink.events)
	}
}

type countingFirstSessionStore struct {
	*fakeStore
	hasClaimingCalls int
	listAllCalls     int
	hasClaiming      bool
}

func (s *countingFirstSessionStore) HasClaimingSession(context.Context) (bool, error) {
	s.hasClaimingCalls++
	return s.hasClaiming, nil
}

func (s *countingFirstSessionStore) ListAllSessions(ctx context.Context) ([]domain.SessionRecord, error) {
	s.listAllCalls++
	return s.fakeStore.ListAllSessions(ctx)
}

func TestIsFirstSessionUsesFastExistenceCheck(t *testing.T) {
	st := &countingFirstSessionStore{fakeStore: newFakeStore()}
	svc := NewWithDeps(Deps{Manager: &fakeCommander{}, Store: st})

	first, err := svc.isFirstSession(context.Background())
	if err != nil || !first {
		t.Fatalf("empty store: first=%v err=%v", first, err)
	}
	st.hasClaiming = true
	first, err = svc.isFirstSession(context.Background())
	if err != nil || first {
		t.Fatalf("non-empty store: first=%v err=%v", first, err)
	}
	if st.hasClaimingCalls != 2 || st.listAllCalls != 0 {
		t.Fatalf("calls = hasClaiming:%d listAll:%d; want 2, 0", st.hasClaimingCalls, st.listAllCalls)
	}
}

func TestDelegatedTaskTitles(t *testing.T) {
	for _, tt := range []struct {
		name string
		in   string
		want string
	}{
		{name: "empty provisional", in: " \n\t ", want: "Untitled task"},
		{name: "short provisional", in: "  tell me a joke  ", want: "tell me a joke"},
		{name: "provisional whitespace", in: "Fix the renderer\nwithout changing the API", want: "Fix the renderer without changing the API"},
		{name: "provisional unicode limit", in: strings.Repeat("一", 101), want: strings.Repeat("一", 100)},
		{name: "provisional byte truncation", in: strings.Repeat(" long", 21), want: strings.TrimSpace(strings.Repeat(" long", 21)[:100])},
	} {
		t.Run(tt.name, func(t *testing.T) {
			if got := delegatedTaskDisplayName(tt.in); got != tt.want {
				t.Fatalf("delegatedTaskDisplayName(%q) = %q, want %q", tt.in, got, tt.want)
			}
		})
	}

	for _, tt := range []struct {
		in   string
		want string
	}{
		{in: "## `Fix renderer.`\nExtra prose", want: "Fix renderer"},
		{in: "Upgrade to C++", want: "Upgrade to C++"},
		{in: "Move to F#", want: "Move to F#"},
		{in: "Fix\x00 renderer", want: "Fix renderer"},
		{in: strings.Repeat("界", 101), want: strings.Repeat("界", 100)},
		{in: " -- ... ", want: ""},
	} {
		if got := generatedTaskTitle(tt.in); got != tt.want {
			t.Errorf("generatedTaskTitle(%q) = %q, want %q", tt.in, got, tt.want)
		}
	}
}

func TestDelegateTaskTitlesATokensWorkerFromTheBriefAlone(t *testing.T) {
	st := newFakeStore()
	st.projects["ao"] = domain.ProjectRecord{ID: "ao", Kind: domain.ProjectKindScratch}
	cmd := &fakeCommander{backgroundResult: "Fix login test"}
	cmd.spawnFunc = func(cfg ports.SpawnConfig) domain.SessionRecord {
		rec := domain.SessionRecord{ID: "mer-9", ProjectID: cfg.ProjectID, Kind: cfg.Kind, DisplayName: cfg.DisplayName}
		st.sessions[rec.ID] = rec
		return rec
	}
	brief := "[via api-bot] fix the login test"
	_, err := (&Service{store: st, manager: cmd, runBackground: runInline}).DelegateTask(
		context.Background(), DelegateTaskInput{ProjectID: "ao", Brief: brief},
	)
	if err != nil {
		t.Fatalf("DelegateTask: %v", err)
	}
	if cmd.spawnedCfg.Prompt != brief || cmd.spawnedCfg.DisplayName != "fix the login test" {
		t.Fatalf("spawn prompt %q, display name %q", cmd.spawnedCfg.Prompt, cmd.spawnedCfg.DisplayName)
	}
	if len(cmd.backgroundCalls) != 1 || cmd.backgroundCalls[0].prompt != "fix the login test" {
		t.Fatalf("title calls = %#v", cmd.backgroundCalls)
	}
	if got := st.sessions["mer-9"].DisplayName; got != "Fix login test" {
		t.Fatalf("display name = %q, want the generated title", got)
	}
}

func TestDelegateTaskStartsPromptlessWorkerWithoutGeneratingTitle(t *testing.T) {
	st := newFakeStore()
	st.projects["ao"] = domain.ProjectRecord{ID: "ao", Kind: domain.ProjectKindScratch}
	cmd := &fakeCommander{}

	out, err := (&Service{store: st, manager: cmd, runBackground: runInline}).DelegateTask(
		context.Background(), DelegateTaskInput{ProjectID: "ao", Brief: " \n\t "},
	)
	if err != nil {
		t.Fatalf("DelegateTask: %v", err)
	}
	if out.WorkerID != "mer-9" || out.OrchestratorID != "" {
		t.Fatalf("out = %#v, want promptless worker mer-9", out)
	}
	if !cmd.spawned || cmd.spawnedCfg.Prompt != "" || cmd.spawnedCfg.DisplayName != "Untitled task" {
		t.Fatalf("spawn cfg = %#v", cmd.spawnedCfg)
	}
	if len(cmd.backgroundCalls) != 0 || len(cmd.sent) != 0 || len(cmd.resumed) != 0 {
		t.Fatalf("promptless spawn ran title work: background=%#v sent=%#v resumed=%#v", cmd.backgroundCalls, cmd.sent, cmd.resumed)
	}
}

func TestGeneratedTaskTitleDoesNotOverwriteManualRename(t *testing.T) {
	st := newFakeStore()
	st.projects["ao"] = domain.ProjectRecord{ID: "ao", Kind: domain.ProjectKindScratch}
	cmd := &fakeCommander{backgroundResult: "Generated title"}
	cmd.spawnFunc = func(cfg ports.SpawnConfig) domain.SessionRecord {
		rec := domain.SessionRecord{ID: "mer-9", ProjectID: cfg.ProjectID, Kind: cfg.Kind, DisplayName: "Mine now"}
		st.sessions[rec.ID] = rec
		return rec
	}

	if _, err := (&Service{store: st, manager: cmd, runBackground: runInline}).DelegateTask(
		context.Background(), DelegateTaskInput{ProjectID: "ao", Brief: "Fix it"},
	); err != nil {
		t.Fatalf("DelegateTask: %v", err)
	}
	if got := st.sessions["mer-9"].DisplayName; got != "Mine now" {
		t.Fatalf("display name = %q, want manual rename preserved", got)
	}
}

func TestDelegateTaskKeepsSpawnSuccessWhenBackgroundTitleFails(t *testing.T) {
	st := newFakeStore()
	st.projects["ao"] = domain.ProjectRecord{ID: "ao", Kind: domain.ProjectKindScratch}
	cmd := &fakeCommander{backgroundErr: errors.New("provider unavailable")}

	out, err := (&Service{store: st, manager: cmd, runBackground: runInline}).DelegateTask(
		context.Background(), DelegateTaskInput{ProjectID: "ao", Brief: "Fix it"},
	)
	if err != nil || out.WorkerID != "mer-9" || !cmd.spawned {
		t.Fatalf("DelegateTask = %#v, %v; want successful worker", out, err)
	}
}

func TestDelegateTaskReturnsBeforeBackgroundTitleCompletes(t *testing.T) {
	st := newFakeStore()
	st.projects["ao"] = domain.ProjectRecord{ID: "ao", Kind: domain.ProjectKindScratch}
	started := make(chan struct{})
	release := make(chan struct{})
	finished := make(chan struct{})
	t.Cleanup(func() {
		select {
		case <-release:
		default:
			close(release)
		}
	})
	cmd := &fakeCommander{backgroundFunc: func(backgroundTaskCall) (string, error) {
		close(started)
		<-release
		close(finished)
		return "Fix it", nil
	}}
	svc := &Service{store: st, manager: cmd}

	out, err := svc.DelegateTask(context.Background(), DelegateTaskInput{ProjectID: "ao", Brief: "Fix it"})
	if err != nil || out.WorkerID != "mer-9" {
		t.Fatalf("DelegateTask = %#v, %v", out, err)
	}
	select {
	case <-started:
	case <-time.After(2 * time.Second):
		t.Fatal("background title request did not start")
	}
	close(release)
	select {
	case <-finished:
	case <-time.After(2 * time.Second):
		t.Fatal("background title request did not finish")
	}
}

func TestDelegateTaskSkipsTitleWhenCapacityIsFull(t *testing.T) {
	st := newFakeStore()
	st.projects["ao"] = domain.ProjectRecord{ID: "ao", Kind: domain.ProjectKindScratch}
	cmd := &fakeCommander{}
	slots := make(chan struct{}, 1)
	slots <- struct{}{}

	out, err := (&Service{store: st, manager: cmd, titleRefinementSlots: slots}).DelegateTask(
		context.Background(), DelegateTaskInput{ProjectID: "ao", Brief: "Fix it"},
	)
	if err != nil || out.WorkerID != "mer-9" || len(cmd.backgroundCalls) != 0 {
		t.Fatalf("DelegateTask = %#v, %v; background=%#v", out, err, cmd.backgroundCalls)
	}
}

func TestKillCancelsBackgroundTitle(t *testing.T) {
	st := newFakeStore()
	st.projects["ao"] = domain.ProjectRecord{ID: "ao", Kind: domain.ProjectKindScratch}
	started := make(chan struct{})
	finished := make(chan struct{})
	cmd := &fakeCommander{backgroundFunc: func(call backgroundTaskCall) (string, error) {
		close(started)
		<-call.ctx.Done()
		close(finished)
		return "", call.ctx.Err()
	}}
	svc := NewWithDeps(Deps{Manager: cmd, Store: st})
	svc.titleRefinementDelay = 0

	if _, err := svc.DelegateTask(context.Background(), DelegateTaskInput{ProjectID: "ao", Brief: "Fix it"}); err != nil {
		t.Fatalf("DelegateTask: %v", err)
	}
	select {
	case <-started:
	case <-time.After(2 * time.Second):
		t.Fatal("background title request did not start")
	}
	if _, err := svc.Kill(context.Background(), "mer-9"); err != nil {
		t.Fatalf("Kill: %v", err)
	}
	select {
	case <-finished:
	case <-time.After(2 * time.Second):
		t.Fatal("background title request was not cancelled")
	}
}

func TestDelegateTaskDefersScratchTitleRefinementAndRespectsCancel(t *testing.T) {
	st := newFakeStore()
	st.projects["ao"] = domain.ProjectRecord{ID: "ao", Kind: domain.ProjectKindScratch}
	called := make(chan time.Time, 2)
	cmd := &fakeCommander{backgroundFunc: func(backgroundTaskCall) (string, error) {
		called <- time.Now()
		return "Fix it", nil
	}}
	svc := NewWithDeps(Deps{Manager: cmd, Store: st})
	if svc.titleRefinementDelay != defaultDelegatedTaskTitleDelay {
		t.Fatalf("default delay = %s, want %s", svc.titleRefinementDelay, defaultDelegatedTaskTitleDelay)
	}
	waiting := make(chan struct{}, 2)
	svc.onTitleRefinementDelay = func() { waiting <- struct{}{} }
	workerDone := make(chan struct{}, 2)
	svc.runBackground = func(work func()) {
		go func() {
			defer func() { workerDone <- struct{}{} }()
			work()
		}()
	}
	svc.titleRefinementDelay = 60 * time.Millisecond

	started := time.Now()
	if _, err := svc.DelegateTask(context.Background(), DelegateTaskInput{ProjectID: "ao", Brief: "Fix it"}); err != nil {
		t.Fatalf("DelegateTask: %v", err)
	}
	select {
	case <-waiting:
	case <-time.After(2 * time.Second):
		t.Fatal("first deferred title refinement did not enter delay")
	}
	select {
	case at := <-called:
		if at.Sub(started) < svc.titleRefinementDelay {
			t.Fatalf("title refinement ran after %s, want >= %s", at.Sub(started), svc.titleRefinementDelay)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("deferred title refinement did not run")
	}
	select {
	case <-workerDone:
	case <-time.After(2 * time.Second):
		t.Fatal("first deferred title refinement did not finish")
	}

	svc.titleRefinementDelay = time.Hour
	if _, err := svc.DelegateTask(context.Background(), DelegateTaskInput{ProjectID: "ao", Brief: "Cancel me"}); err != nil {
		t.Fatalf("DelegateTask: %v", err)
	}
	select {
	case <-waiting:
	case <-time.After(2 * time.Second):
		t.Fatal("second deferred title refinement did not enter delay")
	}
	if occupied := len(svc.titleRefinementSlots); occupied != 0 {
		t.Fatalf("titleRefinementSlots occupied = %d while sleeping, want 0", occupied)
	}
	if _, err := svc.Kill(context.Background(), "mer-9"); err != nil {
		t.Fatalf("Kill: %v", err)
	}
	select {
	case <-workerDone:
	case <-time.After(2 * time.Second):
		t.Fatal("cancelled deferred title refinement worker did not exit")
	}
	select {
	case <-called:
		t.Fatal("cancelled deferred title refinement invoked RunBackgroundTask")
	default:
	}

	svc.titleRefinementDelay = 40 * time.Millisecond
	svc.titleRefinementQuietWindow = 40 * time.Millisecond
	svc.titleRefinementMaxQuietWait = 200 * time.Millisecond
	if _, err := svc.DelegateTask(context.Background(), DelegateTaskInput{ProjectID: "ao", Brief: "Quiet window"}); err != nil {
		t.Fatalf("DelegateTask: %v", err)
	}
	time.Sleep(25 * time.Millisecond)
	bumpAt := time.Now()
	svc.noteTaskSpawnActivity()
	select {
	case at := <-called:
		if sinceBump := at.Sub(bumpAt); sinceBump < 35*time.Millisecond {
			t.Fatalf("title refinement ran %s after subsequent spawn, want >= 40ms quiet window", sinceBump)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("quiet-window title refinement did not run")
	}
}

func runInline(work func()) { work() }

// ao spawn, including orchestrator-owned workers, uses generic Spawn rather than
// the desktop's DelegateTask route. Both must enable the same naming pipeline.
func TestSpawnNamesImplicitWorkerBranchesFromEveryEntryPoint(t *testing.T) {
	for _, tt := range []struct {
		name                    string
		kind                    domain.ProjectKind
		cfg                     ports.SpawnConfig
		wantName, wantKeepTitle bool
	}{
		{name: "CLI worker", cfg: ports.SpawnConfig{ProjectID: "ao", Kind: domain.KindWorker, Prompt: "Fix login redirect"}, wantName: true},
		{name: "orchestrator Chat worker", cfg: ports.SpawnConfig{ProjectID: "ao", Kind: domain.KindWorker, ParentSessionID: "ao-orch", RequestedMode: domain.SessionModeChat, DisplayName: "Review: login", Prompt: "Review login redirect"}, wantName: true, wantKeepTitle: true},
		{name: "orchestrator TUI worker", cfg: ports.SpawnConfig{ProjectID: "ao", Kind: domain.KindWorker, ParentSessionID: "ao-orch", RequestedMode: domain.SessionModeTUI, Prompt: "Review login redirect"}, wantName: true},
		{name: "workspace project", kind: domain.ProjectKindWorkspace, cfg: ports.SpawnConfig{ProjectID: "ao", Kind: domain.KindWorker, Prompt: "Fix login redirect"}, wantName: true},
		{name: "explicit branch", cfg: ports.SpawnConfig{ProjectID: "ao", Kind: domain.KindWorker, Branch: "review/login", Prompt: "Review login"}},
		{name: "no prompt", cfg: ports.SpawnConfig{ProjectID: "ao", Kind: domain.KindWorker, Prompt: " \n "}},
		{name: "orchestrator", cfg: ports.SpawnConfig{ProjectID: "ao", Kind: domain.KindOrchestrator, Prompt: "Coordinate reviews"}},
		{name: "scratch", kind: domain.ProjectKindScratch, cfg: ports.SpawnConfig{ProjectID: "ao", Kind: domain.KindWorker, Prompt: "Review login"}},
		{name: "standalone", cfg: ports.SpawnConfig{Kind: domain.KindWorker, Harness: domain.HarnessCodex, Prompt: "Review login"}},
	} {
		t.Run(tt.name, func(t *testing.T) {
			st := newFakeStore()
			st.projects["ao"] = domain.ProjectRecord{ID: "ao", Kind: tt.kind}
			cmd := &fakeCommander{spawnRecord: domain.SessionRecord{ID: "ao-1", ProjectID: tt.cfg.ProjectID, Kind: tt.cfg.Kind, Harness: domain.HarnessCodex}}
			_, _, _, err := (&Service{store: st, manager: cmd}).Spawn(t.Context(), tt.cfg)
			if err != nil {
				t.Fatal(err)
			}
			if cmd.spawnedCfg.NameFromPrompt != tt.wantName || cmd.spawnedCfg.KeepDisplayName != tt.wantKeepTitle {
				t.Fatalf("naming=%v keepTitle=%v; want %v/%v", cmd.spawnedCfg.NameFromPrompt, cmd.spawnedCfg.KeepDisplayName, tt.wantName, tt.wantKeepTitle)
			}
			if cmd.spawnedCfg.ParentSessionID != tt.cfg.ParentSessionID || cmd.spawnedCfg.Branch != tt.cfg.Branch || cmd.spawnedCfg.DisplayName != tt.cfg.DisplayName {
				t.Fatal("spawn ownership or explicit names changed")
			}
		})
	}
}

func TestStandaloneAndScratchRefineTitleWithImageAttachments(t *testing.T) {
	img := ports.SpawnAttachment{Ext: ".png", Data: []byte("\x89PNG\r\n\x1a\nshot")}

	t.Run("standalone", func(t *testing.T) {
		st := newFakeStore()
		cmd := &fakeCommander{
			backgroundResult: "Fix sidebar card alignment",
			spawnFunc: func(cfg ports.SpawnConfig) domain.SessionRecord {
				rec := domain.SessionRecord{ID: "standalone-1", Kind: cfg.Kind, Harness: cfg.Harness, DisplayName: cfg.DisplayName}
				st.sessions[rec.ID] = rec
				return rec
			},
		}
		svc := &Service{store: st, manager: cmd, runBackground: func(work func()) { work() }}
		if _, _, _, err := svc.Spawn(t.Context(), ports.SpawnConfig{
			Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode,
			DisplayName: "obvious alignment issues here", Prompt: "obvious alignment issues here",
			Attachments: []ports.SpawnAttachment{img},
		}); err != nil {
			t.Fatal(err)
		}
		if len(cmd.backgroundCalls) != 1 || len(cmd.backgroundCalls[0].attachments) != 1 {
			t.Fatalf("backgroundCalls = %#v, want 1 call with attachment", cmd.backgroundCalls)
		}
		if got := st.sessions["standalone-1"].DisplayName; got != "Fix sidebar card alignment" {
			t.Fatalf("displayName = %q, want Fix sidebar card alignment", got)
		}
	})

	t.Run("scratch image-only", func(t *testing.T) {
		st := newFakeStore()
		st.projects["scratch"] = domain.ProjectRecord{ID: "scratch", Kind: domain.ProjectKindScratch}
		cmd := &fakeCommander{
			backgroundResult: "Fix sidebar card alignment",
			spawnFunc: func(cfg ports.SpawnConfig) domain.SessionRecord {
				rec := domain.SessionRecord{ID: "scratch-1", ProjectID: cfg.ProjectID, Kind: cfg.Kind, DisplayName: cfg.DisplayName}
				st.sessions[rec.ID] = rec
				return rec
			},
		}
		svc := &Service{store: st, manager: cmd, runBackground: func(work func()) { work() }}
		if _, err := svc.DelegateTask(t.Context(), DelegateTaskInput{
			ProjectID:   "scratch",
			Attachments: []ports.SpawnAttachment{img},
		}); err != nil {
			t.Fatal(err)
		}
		if len(cmd.backgroundCalls) != 1 || len(cmd.backgroundCalls[0].attachments) != 1 {
			t.Fatalf("backgroundCalls = %#v, want 1 call with attachment", cmd.backgroundCalls)
		}
		if got := st.sessions["scratch-1"].DisplayName; got != "Fix sidebar card alignment" {
			t.Fatalf("displayName = %q, want Fix sidebar card alignment", got)
		}
	})
}
