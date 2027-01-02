package sessionmanager

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	browsersvc "github.com/aoagents/agent-orchestrator/backend/internal/service/browser"
)

// deferredBackground captures the asynchronous half so a test can inspect the
// state the API answered with before the background work runs.
func deferredBackground(m *Manager) *[]func() {
	deferred := &[]func(){}
	m.runBackground = func(work func()) { *deferred = append(*deferred, work) }
	return deferred
}

func asyncChatSpawnConfig(prompt string) ports.SpawnConfig {
	return ports.SpawnConfig{
		ProjectID:     chatTestProject,
		Kind:          domain.KindWorker,
		Harness:       domain.HarnessCodex,
		Prompt:        prompt,
		RequestedMode: domain.SessionModeChat,
		Async:         true,
	}
}

type blockingWorkspacePublishStore struct {
	*fakeStore
	entered chan context.Context
	release chan struct{}
}

type failReadyProvisionStore struct {
	*fakeStore
	failed bool
}

func (s *failReadyProvisionStore) SetSessionProvisionState(ctx context.Context, id domain.SessionID, state domain.SessionProvisionState, message string, now time.Time) (bool, error) {
	if state == domain.SessionProvisionReady && !s.failed {
		s.failed = true
		return false, errors.New("ready write failed")
	}
	return s.fakeStore.SetSessionProvisionState(ctx, id, state, message, now)
}

// seedRecordingStore keeps the provision state each session row was first
// inserted with.
type seedRecordingStore struct {
	*fakeStore
	seeded []domain.SessionProvisionState
}

func (s *seedRecordingStore) CreateSession(ctx context.Context, rec domain.SessionRecord) (domain.SessionRecord, error) {
	s.seeded = append(s.seeded, rec.ProvisionState)
	return s.fakeStore.CreateSession(ctx, rec)
}

type countingHarnessUseGate struct{ active int }

func (g *countingHarnessUseGate) TryBeginHarnessUse(domain.AgentHarness) (func(), bool) {
	g.active++
	return func() { g.active-- }, true
}

func (s *blockingWorkspacePublishStore) SetSessionProvisionedWorkspace(
	ctx context.Context,
	id domain.SessionID,
	branch, workspacePath, workspaceRepoPath string,
	now time.Time,
) (bool, error) {
	s.entered <- ctx
	<-s.release
	return s.fakeStore.SetSessionProvisionedWorkspace(ctx, id, branch, workspacePath, workspaceRepoPath, now)
}

// The point of the asynchronous path: the caller gets an addressable session
// before the expensive work starts, and the opening prompt is already in the
// durable queue rather than waiting on a controller that does not exist.
func TestSpawnAsyncChat_AnswersBeforeWorkspaceAndController(t *testing.T) {
	testAsyncChatAnswersBeforeWorkspaceAndController(t, domain.KindWorker)
}

func testAsyncChatAnswersBeforeWorkspaceAndController(t *testing.T, kind domain.SessionKind) {
	launcher := &recordingLauncher{}
	m, st, rt := newChatManager(t, launcher)
	m.browserCapabilities = browsersvc.NewAuthority()
	deferred := deferredBackground(m)
	ws := m.workspace.(*fakeWorkspace)

	const prompt = "  first line\n    second line\n"
	cfg := asyncChatSpawnConfig(prompt)
	cfg.Kind = kind
	if kind == domain.KindOrchestrator {
		cfg.RequestedMode = ""
	}
	rec, _, _, err := m.Spawn(context.Background(), cfg)
	if err != nil {
		t.Fatalf("spawn: %v", err)
	}
	if rec.Mode != domain.SessionModeChat || rec.ProvisionState != domain.SessionProvisionProvisioning {
		t.Fatalf("provision state = %q, want provisioning", rec.ProvisionState)
	}
	if rec.Metadata.WorkspacePath != "" {
		t.Fatalf("workspace path = %q, want none yet", rec.Metadata.WorkspacePath)
	}
	if ws.lastCfg.SessionID != "" {
		t.Fatal("workspace was created before the caller was answered")
	}
	if len(launcher.started) != 0 {
		t.Fatal("controller started before the caller was answered")
	}
	if got := launcher.queued; len(got) != 1 || got[0] != prompt {
		t.Fatalf("queued = %q, want the opening prompt %q", got, prompt)
	}
	if rt.created != 0 {
		t.Fatal("chat spawn touched the terminal runtime")
	}

	if len(*deferred) != 1 {
		t.Fatalf("background work = %d, want 1", len(*deferred))
	}
	(*deferred)[0]()

	if ws.lastCfg.SessionID != rec.ID {
		t.Fatalf("workspace session = %q, want %q", ws.lastCfg.SessionID, rec.ID)
	}
	if len(launcher.started) != 1 {
		t.Fatalf("controllers started = %d, want 1", len(launcher.started))
	}
	if got := launcher.drained; len(got) != 1 || got[0] != rec.ID {
		t.Fatalf("drained = %v, want %q", got, rec.ID)
	}
	// The queue owns delivery. Sending the prompt again here would run the
	// user's brief twice.
	if len(launcher.turns) != 0 {
		t.Fatalf("prompt was also sent directly: %v", launcher.turns)
	}
	if got := st.sessions[rec.ID].ProvisionState; got != domain.SessionProvisionReady {
		t.Fatalf("provision state after start = %q, want ready", got)
	}
}

func TestSpawnAsyncChatNamesTheCallingSessionAsTheBriefsSender(t *testing.T) {
	for _, tc := range []struct {
		name   string
		sender domain.SessionID
		want   ports.PromptSender
	}{
		{name: "an orchestrator's ao spawn", sender: "orchestrator-1", want: ports.PromptSender{SessionID: "orchestrator-1", UserTask: true}},
		{name: "the user's spawn", want: ports.PromptSender{}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			launcher := &recordingLauncher{}
			m, _, _ := newChatManager(t, launcher)
			m.browserCapabilities = browsersvc.NewAuthority()
			deferredBackground(m)
			cfg := asyncChatSpawnConfig("do the thing")
			cfg.SenderSessionID = tc.sender
			if _, _, _, err := m.Spawn(context.Background(), cfg); err != nil {
				t.Fatalf("spawn: %v", err)
			}
			if got := launcher.queuedSenders; !reflect.DeepEqual(got, []ports.PromptSender{tc.want}) {
				t.Fatalf("queued brief senders = %+v, want [%+v]", got, tc.want)
			}
		})
	}
}

// A view can open the session the moment its row exists. That first row must
// already read as starting: a ready row with no controller looks stopped.
func TestSpawnAsyncChat_FirstRowIsProvisioning(t *testing.T) {
	m, st, _ := newChatManager(t, &recordingLauncher{})
	store := &seedRecordingStore{fakeStore: st}
	m.store = store
	m.browserCapabilities = browsersvc.NewAuthority()
	deferredBackground(m)
	if _, _, _, err := m.Spawn(context.Background(), asyncChatSpawnConfig("do the thing")); err != nil {
		t.Fatalf("spawn: %v", err)
	}
	if len(store.seeded) != 1 || store.seeded[0] != domain.SessionProvisionProvisioning {
		t.Fatalf("seeded provision states = %v, want [provisioning]", store.seeded)
	}
}

func TestSpawnAsyncChatPreservesForegroundEffortDuringBackgroundTitle(t *testing.T) {
	for _, prepared := range []bool{false, true} {
		name := "fresh"
		if prepared {
			name = "prepared"
		}
		t.Run(name, func(t *testing.T) {
			launcher := &recordingLauncher{}
			m, st, _ := newChatManager(t, launcher)
			m.dataDir = t.TempDir()
			m.browserCapabilities = browsersvc.NewAuthority()
			deferred := deferredBackground(m)
			project := st.projects[string(chatTestProject)]
			project.Config.AgentConfig.Effort = "high"
			st.projects[string(chatTestProject)] = project

			cfg := asyncChatSpawnConfig("do the thing")
			if prepared {
				token, err := m.PrepareTaskWorkspace(context.Background(), project)
				if err != nil {
					t.Fatal(err)
				}
				(*deferred)[0]()
				cfg.TaskPreparation = token
			}
			rec, _, _, err := m.Spawn(context.Background(), cfg)
			if err != nil {
				t.Fatal(err)
			}
			if rec.Metadata.Effort != "high" {
				t.Fatalf("effort before controller start = %q, want high", rec.Metadata.Effort)
			}
			if _, err := m.RunBackgroundTask(context.Background(), rec.ID, "title only", "do the thing"); err != nil {
				t.Fatal(err)
			}
			if len(launcher.background) != 1 || launcher.background[0].Effort != "" {
				t.Fatalf("background title task = %#v, want provider-advertised effort", launcher.background)
			}
			if st.sessions[rec.ID].Metadata.Effort != "high" {
				t.Fatal("background task changed the foreground effort")
			}
		})
	}
}

func TestAsyncChatSpawnHoldsHarnessGateThroughControllerStart(t *testing.T) {
	launcher := &recordingLauncher{}
	m, _, _ := newChatManager(t, launcher)
	m.browserCapabilities = browsersvc.NewAuthority()
	deferred := deferredBackground(m)
	gate := &countingHarnessUseGate{}
	m.SetHarnessUseGate(gate)

	if _, _, _, err := m.Spawn(context.Background(), asyncChatSpawnConfig("do the thing")); err != nil {
		t.Fatal(err)
	}
	if gate.active != 1 {
		t.Fatalf("harness uses before background start = %d, want 1", gate.active)
	}
	(*deferred)[0]()
	if len(launcher.started) != 1 || gate.active != 0 {
		t.Fatalf("controller starts = %d, harness uses after start = %d", len(launcher.started), gate.active)
	}
}

// A start that fails after the API answered must leave the session — and the
// messages queued into it — in place, with a reason the user can read.
func TestSpawnAsyncChat_FailedStartKeepsSessionAndReason(t *testing.T) {
	launcher := &recordingLauncher{}
	m, st, _ := newChatManager(t, launcher)
	m.browserCapabilities = browsersvc.NewAuthority()
	deferred := deferredBackground(m)
	ws := m.workspace.(*fakeWorkspace)
	ws.createErr = errors.New("branch already checked out")

	rec, _, _, err := m.Spawn(context.Background(), asyncChatSpawnConfig("do the thing"))
	if err != nil {
		t.Fatalf("spawn: %v", err)
	}
	(*deferred)[0]()

	stored, ok := st.sessions[rec.ID]
	if !ok {
		t.Fatal("failed start deleted the session the user is looking at")
	}
	if stored.ProvisionState != domain.SessionProvisionFailed {
		t.Fatalf("provision state = %q, want failed", stored.ProvisionState)
	}
	if !strings.Contains(stored.ProvisionError, "branch already checked out") {
		t.Fatalf("provision error = %q, want the workspace failure", stored.ProvisionError)
	}
	if len(launcher.started) != 0 {
		t.Fatal("controller started despite the workspace failing")
	}
}

// #8905: a chat start whose project folder lost its .git must tell the user
// how to recover in the "Session setup failed" card, not show git's raw exit
// 128 from the background workspace step.
func TestSpawnAsyncChat_ProjectNotARepoShowsRecoveryGuidance(t *testing.T) {
	launcher := &recordingLauncher{}
	m, st, _ := newChatManager(t, launcher)
	m.browserCapabilities = browsersvc.NewAuthority()
	deferred := deferredBackground(m)
	ws := m.workspace.(*fakeWorkspace)
	ws.createErr = fmt.Errorf("gitworktree: worktree list: %w", &ports.WorkspaceNotARepoError{
		Path: "/work/ws",
		Err:  errors.New("git -C /work/ws worktree list --porcelain: exit status 128: fatal: not a git repository (or any of the parent directories): .git"),
	})

	rec, _, _, err := m.Spawn(context.Background(), asyncChatSpawnConfig("do the thing"))
	if err != nil {
		t.Fatalf("spawn: %v", err)
	}
	(*deferred)[0]()

	stored := st.sessions[rec.ID]
	if stored.ProvisionState != domain.SessionProvisionFailed {
		t.Fatalf("provision state = %q, want failed", stored.ProvisionState)
	}
	if strings.Contains(stored.ProvisionError, "exit status 128") {
		t.Fatalf("provision error leaked the raw git failure: %q", stored.ProvisionError)
	}
	want, _, _, _ := ProjectNotARepoGuidance(ws.createErr)
	if stored.ProvisionError != want || !strings.Contains(want, "/work/ws") || !strings.Contains(want, "git init") {
		t.Fatalf("provision error = %q, want recovery guidance %q", stored.ProvisionError, want)
	}
}

func TestSpawnAsyncChat_UsageLimitedStartSaysSoAndRetrySendsTheSavedPrompt(t *testing.T) {
	launcher := &recordingLauncher{startErr: fmt.Errorf(`%w: ACP session/new: {"code":-32603,"message":"Internal error","data":{"details":"API error: 429"}}`, ports.ErrChatUsageLimited)}
	m, st, _ := newChatManager(t, launcher)
	m.browserCapabilities = browsersvc.NewAuthority()
	deferred := deferredBackground(m)

	rec, _, _, err := m.Spawn(context.Background(), asyncChatSpawnConfig("do the thing"))
	if err != nil {
		t.Fatal(err)
	}
	(*deferred)[0]()
	stored := st.sessions[rec.ID]
	if stored.ProvisionState != domain.SessionProvisionFailed || stored.ProvisionError != usageLimitedStartMessage {
		t.Fatalf("provision = %q %q, want failed with the usage limit message", stored.ProvisionState, stored.ProvisionError)
	}

	launcher.startErr = nil
	if _, err := m.ResumeAgentWithMode(context.Background(), rec.ID); err != nil {
		t.Fatalf("retry: %v", err)
	}
	(*deferred)[1]()
	stored = st.sessions[rec.ID]
	if stored.ProvisionState != domain.SessionProvisionReady || stored.ProvisionError != "" {
		t.Fatalf("after retry = %q %q, want ready with no error", stored.ProvisionState, stored.ProvisionError)
	}
	if !slices.Equal(launcher.queued, []string{"do the thing"}) || len(launcher.drained) != 1 {
		t.Fatalf("queued = %q, drained %d times, want the first message kept and sent once", launcher.queued, len(launcher.drained))
	}
}

func TestSpawnAsyncChat_UsageLimitedSubagentIsNotToldToRetry(t *testing.T) {
	launcher := &recordingLauncher{startErr: ports.ErrChatUsageLimited}
	m, st, _ := newChatManager(t, launcher)
	deferred := deferredBackground(m)
	parent := subagentParent(t, st, ports.PermissionModeAuto)

	rec, _, _, err := m.Spawn(context.Background(), subagentConfig(parent.ID))
	if err != nil {
		t.Fatal(err)
	}
	(*deferred)[0]()
	stored := st.sessions[rec.ID]
	if stored.ProvisionState != domain.SessionProvisionFailed || stored.ProvisionError != usageLimitedStartNoRetryMessage {
		t.Fatalf("provision = %q %q, want failed without retry advice", stored.ProvisionState, stored.ProvisionError)
	}
}

func TestSpawnAsyncChat_DrainFailureLeavesRetryableSession(t *testing.T) {
	launcher := &recordingLauncher{drainErr: errors.New("controller stopped before dispatch")}
	m, st, _ := newChatManager(t, launcher)
	m.browserCapabilities = browsersvc.NewAuthority()
	deferred := deferredBackground(m)
	rec, _, _, err := m.Spawn(context.Background(), asyncChatSpawnConfig("do the thing"))
	if err != nil {
		t.Fatal(err)
	}
	(*deferred)[0]()
	stored := st.sessions[rec.ID]
	if stored.ProvisionState != domain.SessionProvisionFailed || !strings.Contains(stored.ProvisionError, "controller stopped before dispatch") {
		t.Fatalf("drain failure left %+v, want failed session with retry reason", stored)
	}
	if len(launcher.stopped) != 1 || launcher.stopped[0] != rec.ID {
		t.Fatalf("stopped controllers = %v, want failed controller stopped", launcher.stopped)
	}
	if got := runningProvisionStep(stored.ProvisionSteps); got != domain.SessionProvisionStepAgent {
		t.Fatalf("failed step = %q, want agent", got)
	}
}

func TestResumeFailedAsyncChatSpawnRetriesSameSessionAndQueue(t *testing.T) {
	testResumeFailedAsyncChatSpawn(t, domain.KindWorker)
}

func TestResumeFailedAsyncChatSpawnPreservesResolvedEffort(t *testing.T) {
	for _, selection := range []struct {
		name          string
		effort        string
		projectEffort string
		wantEffort    string
	}{
		{name: "high", effort: "high", wantEffort: "high"},
		{name: "extra_high", effort: "xhigh", wantEffort: "xhigh"},
		{name: "omitted_without_project_default"},
		{name: "omitted_with_project_default", projectEffort: "medium", wantEffort: "medium"},
	} {
		for _, projectDefault := range []struct {
			name   string
			change bool
		}{
			{name: "unchanged_defaults"},
			{name: "changed_defaults", change: true},
		} {
			t.Run(selection.name+"/"+projectDefault.name, func(t *testing.T) {
				launcher := &recordingLauncher{}
				m, st, _ := newChatManager(t, launcher)
				m.dataDir = t.TempDir()
				m.browserCapabilities = browsersvc.NewAuthority()
				m.modelCatalog = tuningCatalog{catalog: ports.AgentModelCatalog{Models: []ports.AgentModelInfo{
					{ID: "gpt-test", Efforts: []string{"low", "medium", "high", "xhigh"}},
				}}}
				deferred := deferredBackground(m)
				ws := m.workspace.(*fakeWorkspace)
				ws.createErr = errors.New("temporary git failure")
				project := st.projects[string(chatTestProject)]
				project.Config.AgentConfig.Effort = selection.projectEffort
				st.projects[string(chatTestProject)] = project
				cfg := asyncChatSpawnConfig("do the thing")
				cfg.AgentConfig = ports.AgentConfig{Model: "gpt-test", Effort: selection.effort}
				cfg.EffortOverride = selection.effort != ""
				rec, _, _, err := m.Spawn(context.Background(), cfg)
				if err != nil {
					t.Fatal(err)
				}
				(*deferred)[0]()
				failed := st.sessions[rec.ID]
				if failed.ProvisionState != domain.SessionProvisionFailed {
					t.Fatalf("initial provision state = %q, want failed", failed.ProvisionState)
				}
				if failed.Metadata.Effort != selection.wantEffort {
					t.Fatalf("saved effort = %q, want %q", failed.Metadata.Effort, selection.wantEffort)
				}

				if projectDefault.change {
					project.Config.AgentConfig.Effort = "low"
					st.projects[string(chatTestProject)] = project
				}
				ws.createErr = nil
				retried, err := m.ResumeAgentWithMode(context.Background(), rec.ID)
				if err != nil {
					t.Fatalf("retry failed start: %v", err)
				}
				if retried.Session.ID != rec.ID || len(*deferred) != 2 {
					t.Fatal("retry did not reuse the failed session with one background start")
				}
				(*deferred)[1]()
				if len(launcher.started) != 1 {
					t.Fatalf("controllers started = %d, want 1", len(launcher.started))
				}
				if got := launcher.started[0]; got.Model != "gpt-test" || got.Effort != selection.wantEffort {
					t.Fatalf("retried model/effort = %q/%q, want gpt-test/%q", got.Model, got.Effort, selection.wantEffort)
				}
				ready := st.sessions[rec.ID]
				if ready.ProvisionState != domain.SessionProvisionReady || ready.Metadata.Effort != selection.wantEffort {
					t.Fatalf("retry state/effort = %q/%q, want ready/%q", ready.ProvisionState, ready.Metadata.Effort, selection.wantEffort)
				}
				if len(launcher.queued) != 1 || len(launcher.drained) != 1 {
					t.Fatalf("prompts queued = %d, queues drained = %d, want 1 each", len(launcher.queued), len(launcher.drained))
				}
			})
		}
	}
}

func TestResumeFailedAsyncChatSpawnRevalidatesSavedTuning(t *testing.T) {
	for _, tc := range []struct {
		name         string
		model        string
		chatModel    string
		catalogDrift bool
		catalogError bool
		wantModel    string
		wantEffort   string
	}{
		{name: "empty_saved_model_ignores_changed_project_model", model: "", wantEffort: "xhigh"},
		{name: "provider_default_capabilities_changed", model: "", catalogDrift: true},
		{name: "empty_saved_model_then_chat_model_lacks_effort", model: "", chatModel: "small", wantModel: "small"},
		{name: "empty_saved_model_then_chat_model_supports_effort", model: "", chatModel: "large", wantModel: "large", wantEffort: "xhigh"},
		{name: "chat_model_lacks_saved_effort", model: "original", chatModel: "small", wantModel: "small"},
		{name: "chat_model_supports_saved_effort", model: "original", chatModel: "large", wantModel: "large", wantEffort: "xhigh"},
		{name: "saved_model_capabilities_changed", model: "original", catalogDrift: true, wantModel: "original"},
		{name: "catalog_unavailable", model: "original", catalogError: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			launcher := &recordingLauncher{}
			m, st, _ := newChatManager(t, launcher)
			m.dataDir = t.TempDir()
			m.browserCapabilities = browsersvc.NewAuthority()
			catalog := ports.AgentModelCatalog{Models: []ports.AgentModelInfo{
				{ID: "original", IsDefault: true, Efforts: []string{"high", "xhigh"}},
				{ID: "small", Efforts: []string{"low", "medium"}},
				{ID: "large", Efforts: []string{"high", "xhigh"}},
			}}
			m.modelCatalog = tuningCatalog{catalog: catalog}
			deferred := deferredBackground(m)
			ws := m.workspace.(*fakeWorkspace)
			ws.createErr = errors.New("temporary git failure")
			cfg := asyncChatSpawnConfig("do the thing")
			cfg.AgentConfig = ports.AgentConfig{Model: tc.model, Effort: "xhigh"}
			cfg.EffortOverride = true
			rec, _, _, err := m.Spawn(context.Background(), cfg)
			if err != nil {
				t.Fatal(err)
			}
			(*deferred)[0]()
			failed := st.sessions[rec.ID]
			if failed.ProvisionState != domain.SessionProvisionFailed || failed.Metadata.ProviderConversationID != "" {
				t.Fatalf("initial failure = %+v, want failed before provider start", failed)
			}
			if failed.Metadata.Model != tc.model || failed.Metadata.Effort != "xhigh" {
				t.Fatalf("saved model/effort = %q/%q, want %q/xhigh", failed.Metadata.Model, failed.Metadata.Effort, tc.model)
			}
			project := st.projects[string(chatTestProject)]
			project.Config.AgentConfig = domain.AgentConfig{Model: "small", Effort: "low"}
			st.projects[string(chatTestProject)] = project
			if tc.chatModel != "" {
				if err := m.PersistChatModel(context.Background(), rec.ID, tc.chatModel); err != nil {
					t.Fatal(err)
				}
				updated := st.sessions[rec.ID]
				if updated.Metadata.Model != tc.chatModel || updated.Metadata.Effort != "xhigh" {
					t.Fatalf("saved pair before Retry = %q/%q, want %q/xhigh", updated.Metadata.Model, updated.Metadata.Effort, tc.chatModel)
				}
			}
			if tc.catalogDrift {
				catalog.Models[0].Efforts = []string{"low", "medium"}
			}
			var refreshes []bool
			refreshed := make(chan struct{}, 4)
			m.modelCatalog = refreshRecordingCatalog{saved: catalog, fresh: catalog, refreshes: &refreshes, refreshed: refreshed}
			if tc.catalogError {
				m.modelCatalog = tuningCatalog{err: errors.New("catalog offline")}
			}
			ws.createErr = nil
			_, err = m.ResumeAgentWithMode(context.Background(), rec.ID)
			if tc.catalogError {
				// An unreadable catalog no longer blocks the retry: the CLI decides.
				if err != nil || len(*deferred) != 2 {
					t.Fatalf("catalog error = %v, deferred starts = %d, want the retry to go ahead", err, len(*deferred))
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			(*deferred)[1]()
			if len(launcher.started) != 1 {
				t.Fatalf("controllers started = %d, want 1", len(launcher.started))
			}
			if got := launcher.started[0]; got.Model != tc.wantModel || got.Effort != tc.wantEffort {
				t.Fatalf("launch model/effort = %q/%q, want %q/%q", got.Model, got.Effort, tc.wantModel, tc.wantEffort)
			}
			ready := st.sessions[rec.ID]
			if ready.ProvisionState != domain.SessionProvisionReady || ready.Metadata.Model != tc.wantModel || ready.Metadata.Effort != tc.wantEffort {
				t.Fatalf("persisted retry = %+v, want ready with launched tuning", ready)
			}
			if len(refreshes) == 0 {
				t.Fatalf("catalog reads = %v, want validation against the saved catalog", refreshes)
			}
			if tc.catalogDrift {
				// Drift is answered from the saved catalog; the rediscovery runs
				// in the background rather than inside the retry.
				waitForBackgroundRefresh(t, refreshed)
			}
			if len(launcher.queued) != 1 || len(launcher.drained) != 1 {
				t.Fatalf("opening prompts = %d, drains = %d, want 1 each", len(launcher.queued), len(launcher.drained))
			}
		})
	}
}

func testResumeFailedAsyncChatSpawn(t *testing.T, kind domain.SessionKind) {
	launcher := &recordingLauncher{}
	m, st, _ := newChatManager(t, launcher)
	m.browserCapabilities = browsersvc.NewAuthority()
	deferred := deferredBackground(m)
	gate := &countingHarnessUseGate{}
	m.SetHarnessUseGate(gate)
	ws := m.workspace.(*fakeWorkspace)
	ws.createErr = errors.New("temporary git failure")
	cfg := asyncChatSpawnConfig("do the thing")
	cfg.Kind = kind
	if kind == domain.KindOrchestrator {
		cfg.RequestedMode = ""
	}
	rec, _, _, err := m.Spawn(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	(*deferred)[0]()
	if st.sessions[rec.ID].ProvisionState != domain.SessionProvisionFailed || st.sessions[rec.ID].IsTerminated {
		t.Fatal("initial start did not fail")
	}

	ws.createErr = nil
	retried, err := m.ResumeAgentWithMode(context.Background(), rec.ID)
	if err != nil {
		t.Fatalf("retry failed start: %v", err)
	}
	if retried.Session.ID != rec.ID || retried.Session.ProvisionState != domain.SessionProvisionProvisioning {
		t.Fatalf("retry result = %+v, want same provisioning session", retried.Session)
	}
	if gate.active != 1 {
		t.Fatalf("harness uses before retry background start = %d, want 1", gate.active)
	}
	if len(launcher.queued) != 1 {
		t.Fatalf("opening prompt queued %d times, want once", len(launcher.queued))
	}
	if _, err := m.ResumeAgentWithMode(context.Background(), rec.ID); !errors.Is(err, ErrResumeInProgress) {
		t.Fatalf("second resume during background retry = %v, want ErrResumeInProgress", err)
	}
	if len(*deferred) != 2 {
		t.Fatalf("background starts = %d, want only initial attempt and one retry", len(*deferred))
	}
	(*deferred)[1]()
	if gate.active != 0 {
		t.Fatalf("harness uses after retry background start = %d, want 0", gate.active)
	}
	if got := st.sessions[rec.ID].ProvisionState; got != domain.SessionProvisionReady {
		t.Fatalf("retry provision state = %q, want ready", got)
	}
	if len(launcher.started) != 1 || len(launcher.drained) != 1 {
		t.Fatalf("controllers started = %d, queues drained = %d", len(launcher.started), len(launcher.drained))
	}
}

func TestResumeCannotStartSecondControllerDuringInitialAsyncSpawn(t *testing.T) {
	m, _, _ := newChatManager(t, &recordingLauncher{})
	m.browserCapabilities = browsersvc.NewAuthority()
	deferred := deferredBackground(m)
	rec, _, _, err := m.Spawn(context.Background(), asyncChatSpawnConfig("do the thing"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := m.ResumeAgentWithMode(context.Background(), rec.ID); !errors.Is(err, ErrResumeInProgress) {
		t.Fatalf("resume while initial start is provisioning = %v, want ErrResumeInProgress", err)
	}
	if len(*deferred) != 1 {
		t.Fatalf("background starts = %d, want only initial start", len(*deferred))
	}
	(*deferred)[0]()
}

func TestResumeFailedAsyncChatSpawnRetainsOpeningAttachments(t *testing.T) {
	dataDir := t.TempDir()
	workspaceDir := t.TempDir()
	st := newFakeStore()
	st.projects[string(chatTestProject)] = domain.ProjectRecord{ID: string(chatTestProject), Config: testRoleAgents()}
	ws := &fakeWorkspace{path: workspaceDir, createErr: errors.New("temporary git failure")}
	m := New(Deps{
		Runtime: &fakeRuntime{}, Agents: fakeAgents{}, Workspace: ws, Store: st,
		Messenger: &fakeMessenger{}, Chat: &recordingLauncher{}, Lifecycle: &fakeLCM{store: st},
		DataDir: dataDir, LookPath: func(string) (string, error) { return "/bin/true", nil },
	})
	m.browserCapabilities = browsersvc.NewAuthority()
	deferred := deferredBackground(m)
	cfg := asyncChatSpawnConfig("look at this")
	cfg.Attachments = []ports.SpawnAttachment{{Ext: ".png", Data: []byte("image")}}
	rec, _, _, err := m.Spawn(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	(*deferred)[0]()
	if got := st.sessions[rec.ID].ProvisionState; got != domain.SessionProvisionFailed {
		t.Fatalf("first start state = %q, want failed", got)
	}
	ws.createErr = nil
	if _, err := m.ResumeAgentWithMode(context.Background(), rec.ID); err != nil {
		t.Fatal(err)
	}
	(*deferred)[1]()
	attachment := filepath.Join(workspaceDir, attachmentsDir, "attachment-1.png")
	if body, err := os.ReadFile(attachment); err != nil || string(body) != "image" {
		t.Fatalf("opening attachment after retry = %q, %v", body, err)
	}
}

func TestResumeFailedAsyncChatSpawnRetriesAttachmentProjection(t *testing.T) {
	dataDir := t.TempDir()
	workspacePath := filepath.Join(t.TempDir(), "workspace")
	if err := os.WriteFile(workspacePath, []byte("not a directory"), 0o644); err != nil {
		t.Fatal(err)
	}
	st := newFakeStore()
	st.projects[string(chatTestProject)] = domain.ProjectRecord{ID: string(chatTestProject), Config: testRoleAgents()}
	ws := &fakeWorkspace{path: workspacePath}
	m := New(Deps{
		Runtime: &fakeRuntime{}, Agents: fakeAgents{}, Workspace: ws, Store: st,
		Messenger: &fakeMessenger{}, Chat: &recordingLauncher{}, Lifecycle: &fakeLCM{store: st},
		DataDir: dataDir, LookPath: func(string) (string, error) { return "/bin/true", nil },
	})
	m.browserCapabilities = browsersvc.NewAuthority()
	deferred := deferredBackground(m)
	cfg := asyncChatSpawnConfig("look at this")
	cfg.Attachments = []ports.SpawnAttachment{{Ext: ".png", Data: []byte("image")}}
	rec, _, _, err := m.Spawn(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	(*deferred)[0]()
	failed := st.sessions[rec.ID]
	if failed.ProvisionState != domain.SessionProvisionFailed || failed.Metadata.WorkspacePath != workspacePath {
		t.Fatalf("projection failure did not retain reusable workspace: %+v", failed)
	}
	if err := os.Remove(workspacePath); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(workspacePath, 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := m.ResumeAgentWithMode(context.Background(), rec.ID); err != nil {
		t.Fatal(err)
	}
	(*deferred)[1]()
	attachment := filepath.Join(workspacePath, attachmentsDir, "attachment-1.png")
	if body, err := os.ReadFile(attachment); err != nil || string(body) != "image" {
		t.Fatalf("attachment after projection retry = %q, %v", body, err)
	}
}

func TestResumeFailedAsyncChatSpawnReusesPublishedWorkspace(t *testing.T) {
	launcher := &recordingLauncher{}
	m, st, _ := newChatManager(t, launcher)
	m.browserCapabilities = browsersvc.NewAuthority()
	deferred := deferredBackground(m)
	workspacePath := t.TempDir()
	project := st.projects[string(chatTestProject)]
	project.Config.PostCreate = []string{"printf x >> provision-runs"}
	st.projects[string(chatTestProject)] = project
	if err := os.WriteFile(filepath.Join(workspacePath, "provision-runs"), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	st.sessions["mer-1"] = domain.SessionRecord{
		ID: "mer-1", ProjectID: chatTestProject, Kind: domain.KindWorker,
		Harness: domain.HarnessCodex, Mode: domain.SessionModeChat,
		ProvisionState: domain.SessionProvisionFailed,
		Metadata:       domain.SessionMetadata{Branch: "ao/mer-1/root", WorkspacePath: workspacePath},
	}
	ws := m.workspace.(*fakeWorkspace)
	ws.createErr = errors.New("must not create another worktree")

	if _, err := m.ResumeAgentWithMode(context.Background(), "mer-1"); err != nil {
		t.Fatal(err)
	}
	(*deferred)[0]()
	if ws.createCount != 0 {
		t.Fatalf("workspace creates = %d, want reuse", ws.createCount)
	}
	if got := st.sessions["mer-1"].ProvisionState; got != domain.SessionProvisionReady {
		t.Fatalf("provision state = %q, want ready", got)
	}
	if body, err := os.ReadFile(filepath.Join(workspacePath, "provision-runs")); err != nil || string(body) != "x" {
		t.Fatalf("post-create ran again on published workspace: %q, %v", body, err)
	}
}

func TestResumeFailedAsyncChatSpawnKeepsRequestedBranch(t *testing.T) {
	for name, tc := range map[string]struct {
		branch     func(project domain.ProjectRecord, dataDir string) string
		kind       domain.SessionKind
		lookupErr  error
		postCreate []string
	}{
		"lookup failed": {lookupErr: ports.ErrWorkspaceBranchNotFetched},
		"lookup failed, name starts like a generated one": {
			branch: func(project domain.ProjectRecord, dataDir string) string {
				return DefaultOrchestratorBranch(sessionPrefix(project), dataDir) + "-fix"
			},
			kind: domain.KindOrchestrator, lookupErr: ports.ErrWorkspaceBranchNotFetched,
		},
		"lookup failed, name equals the session's generated one": {
			branch: func(project domain.ProjectRecord, dataDir string) string {
				return DefaultSpawnBranch("mer-1", domain.KindWorker, sessionPrefix(project), domain.ProjectKindSingleRepo, dataDir)
			},
			lookupErr: ports.ErrWorkspaceBranchNotFetched,
		},
		"setup failed": {postCreate: []string{"exit 3"}},
	} {
		t.Run(name, func(t *testing.T) {
			m, st, _ := newChatManager(t, &recordingLauncher{})
			m.browserCapabilities = browsersvc.NewAuthority()
			deferred := deferredBackground(m)
			project := st.projects[string(chatTestProject)]
			cfg := asyncChatSpawnConfig("do the thing")
			cfg.Branch = "feat/x"
			if tc.branch != nil {
				cfg.Branch = tc.branch(project, m.dataDir)
			}
			if tc.kind != "" {
				cfg.Kind = tc.kind
			}
			branch := cfg.Branch
			project.Path = "/repo/mer"
			project.Config.DefaultBranch = "main"
			project.Config.PostCreate = tc.postCreate
			st.projects[string(chatTestProject)] = project
			ws := m.workspace.(*fakeWorkspace)
			ws.path = t.TempDir()
			lookupErr, lookups := tc.lookupErr, 0
			ws.fetchFunc = func(_ context.Context, _ string, target ports.WorkspaceDefaultBranch) error {
				if target.Branch != branch {
					return nil
				}
				lookups++
				return lookupErr
			}
			rec, _, _, err := m.Spawn(context.Background(), cfg)
			if err != nil {
				t.Fatal(err)
			}
			if rec.ID != "mer-1" {
				t.Fatalf("session ID = %q, want mer-1", rec.ID)
			}
			(*deferred)[0]()
			for attempt := 1; attempt <= 2; attempt++ {
				stored := st.sessions[rec.ID]
				if stored.ProvisionState != domain.SessionProvisionFailed || stored.Metadata.Branch != branch || stored.Metadata.WorkspacePath != "" {
					t.Fatalf("attempt %d left state %q, branch %q, workspace %q; want failed on %q without a workspace",
						attempt, stored.ProvisionState, stored.Metadata.Branch, stored.Metadata.WorkspacePath, branch)
				}
				if attempt == 2 {
					lookupErr = nil
					project.Config.PostCreate = nil
					st.projects[string(chatTestProject)] = project
				}
				if _, err := m.ResumeAgentWithMode(context.Background(), rec.ID); err != nil {
					t.Fatal(err)
				}
				(*deferred)[attempt]()
			}
			if got := st.sessions[rec.ID].ProvisionState; got != domain.SessionProvisionReady {
				t.Fatalf("provision state = %q, want ready", got)
			}
			if lookups != 3 || ws.lastCfg.Branch != branch {
				t.Fatalf("lookups = %d, worktree branch = %q; want 3 lookups and %q", lookups, ws.lastCfg.Branch, branch)
			}
		})
	}
}

func TestResumeFailedAsyncChatSpawnAdoptsLiveController(t *testing.T) {
	launcher := &recordingLauncher{live: true}
	m, st, _ := newChatManager(t, launcher)
	st.sessions["mer-1"] = domain.SessionRecord{
		ID: "mer-1", ProjectID: chatTestProject, Kind: domain.KindWorker,
		Harness: domain.HarnessCodex, Mode: domain.SessionModeChat,
		ProvisionState: domain.SessionProvisionFailed,
	}

	result, err := m.ResumeAgentWithMode(context.Background(), "mer-1")
	if err != nil {
		t.Fatal(err)
	}
	if result.Session.ProvisionState != domain.SessionProvisionReady || len(launcher.started) != 0 || len(launcher.drained) != 1 {
		t.Fatalf("adoption = %+v, controllers started = %d, queues drained = %d", result.Session, len(launcher.started), len(launcher.drained))
	}
	if len(result.Session.ProvisionSteps) != 1 || result.Session.ProvisionSteps[0].ID != domain.SessionProvisionStepAgent || result.Session.ProvisionSteps[0].Status != domain.SessionProvisionStepDone {
		t.Fatalf("retry steps = %+v, want completed agent step", result.Session.ProvisionSteps)
	}
}

func TestResumeFailedAsyncChatSpawnExistingConversationBypassesLaunchTuning(t *testing.T) {
	launcher := &recordingLauncher{}
	m, st, _ := newChatManager(t, launcher)
	m.dataDir = t.TempDir()
	var catalogCalls int
	m.modelCatalog = tuningCatalog{err: errors.New("catalog offline"), calls: &catalogCalls}
	st.sessions["mer-1"] = domain.SessionRecord{
		ID: "mer-1", ProjectID: chatTestProject, Kind: domain.KindWorker,
		Harness: domain.HarnessCodex, Mode: domain.SessionModeChat,
		ProvisionState: domain.SessionProvisionFailed,
		Metadata: domain.SessionMetadata{
			WorkspacePath: t.TempDir(), Branch: "ao/mer-1",
			ProviderConversationID: "thread-existing", Model: "small", Effort: "xhigh",
		},
	}
	result, err := m.ResumeAgentWithMode(context.Background(), "mer-1")
	if err != nil {
		t.Fatal(err)
	}
	if result.Session.ProvisionState != domain.SessionProvisionReady || catalogCalls != 0 {
		t.Fatalf("existing conversation retry state = %q, catalog calls = %d, want ready without new-launch validation", result.Session.ProvisionState, catalogCalls)
	}
	if result.Session.Metadata.Effort != "xhigh" || len(launcher.started) != 1 || launcher.started[0].ProviderConversationID != "thread-existing" {
		t.Fatalf("retry did not resume the existing provider conversation: %+v", launcher.started)
	}
	if len(launcher.queued) != 0 || len(launcher.drained) != 1 {
		t.Fatalf("prompts queued = %d, queues drained = %d, want 0 and 1", len(launcher.queued), len(launcher.drained))
	}
}

func TestResumeFailedAsyncChatSpawn_UsageLimitDoesNotPromiseToSendAFailedMessage(t *testing.T) {
	m, st, _ := newChatManager(t, &recordingLauncher{startErr: ports.ErrChatUsageLimited})
	st.sessions["mer-1"] = domain.SessionRecord{
		ID: "mer-1", ProjectID: chatTestProject, Kind: domain.KindWorker,
		Harness: domain.HarnessClaudeCode, Mode: domain.SessionModeChat,
		ProvisionState: domain.SessionProvisionFailed,
		Metadata:       domain.SessionMetadata{WorkspacePath: t.TempDir(), Branch: "ao/mer-1", ProviderConversationID: "thread-existing"},
	}
	if _, err := m.ResumeAgentWithMode(context.Background(), "mer-1"); !errors.Is(err, ports.ErrChatUsageLimited) {
		t.Fatalf("retry error = %v, want the usage limit", err)
	}
	if stored := st.sessions["mer-1"]; stored.ProvisionState != domain.SessionProvisionFailed || stored.ProvisionError != usageLimitedResumedStartMessage {
		t.Fatalf("provision = %q %q, want failed with advice to resend", stored.ProvisionState, stored.ProvisionError)
	}
}

func TestResumeFailedAsyncChatSpawnResetsChecklist(t *testing.T) {
	for _, live := range []bool{false, true} {
		for _, failure := range []string{"", "drain", "ready"} {
			name := "provider/" + failure
			if live {
				name = "live/" + failure
			}
			t.Run(name, func(t *testing.T) {
				launcher := &recordingLauncher{live: live}
				if failure == "drain" {
					launcher.drainErr = errors.New("drain failed")
				}
				m, st, _ := newChatManager(t, launcher)
				if failure == "ready" {
					m.store = &failReadyProvisionStore{fakeStore: st}
				}
				st.sessions["mer-1"] = domain.SessionRecord{
					ID: "mer-1", ProjectID: chatTestProject, Kind: domain.KindWorker,
					Harness: domain.HarnessCodex, Mode: domain.SessionModeChat,
					ProvisionState: domain.SessionProvisionFailed,
					ProvisionSteps: []domain.SessionProvisionStep{{ID: domain.SessionProvisionStepWorktree, Status: domain.SessionProvisionStepDone}},
					Metadata:       domain.SessionMetadata{WorkspacePath: t.TempDir(), Branch: "ao/mer-1", ProviderConversationID: "thread-existing"},
				}
				result, err := m.ResumeAgentWithMode(context.Background(), "mer-1")
				stored := st.sessions["mer-1"]
				if len(stored.ProvisionSteps) != 1 || stored.ProvisionSteps[0].ID != domain.SessionProvisionStepAgent {
					t.Fatalf("retry retained stale checklist: %+v", stored.ProvisionSteps)
				}
				if failure != "" {
					if err == nil || stored.ProvisionState != domain.SessionProvisionFailed || runningProvisionStep(stored.ProvisionSteps) != domain.SessionProvisionStepAgent {
						t.Fatalf("failed retry = %+v, error = %v", stored, err)
					}
				} else if err != nil || result.Session.ProvisionState != domain.SessionProvisionReady || result.Session.ProvisionSteps[0].Status != domain.SessionProvisionStepDone {
					t.Fatalf("successful retry = %+v, error = %v", result.Session, err)
				}
			})
		}
	}
}

func TestCancelAsyncChatSpawnClearsStaleStartingState(t *testing.T) {
	m, st, _ := newChatManager(t, &recordingLauncher{})
	st.sessions["mer-1"] = domain.SessionRecord{
		ID: "mer-1", ProvisionState: domain.SessionProvisionProvisioning,
	}
	if err := m.cancelAsyncChatSpawn(context.Background(), "mer-1"); err != nil {
		t.Fatal(err)
	}
	if got := st.sessions["mer-1"].ProvisionState; got != domain.SessionProvisionFailed {
		t.Fatalf("provision state = %q, want failed", got)
	}
}

// An empty brief queues no turn, so the row still matches the seed-state
// predicate that spawn rollback deletes on. Once the id has been handed to a
// client, deleting it would turn an open session into a 404.
func TestSpawnAsyncChat_PublishedSessionIsNeverDeleted(t *testing.T) {
	launcher := &recordingLauncher{startErr: errors.New("provider refused the session")}
	m, st, _ := newChatManager(t, launcher)
	m.browserCapabilities = browsersvc.NewAuthority()
	deferred := deferredBackground(m)

	rec, _, _, err := m.Spawn(context.Background(), asyncChatSpawnConfig(" \n\t "))
	if err != nil {
		t.Fatalf("spawn: %v", err)
	}
	if len(launcher.queued) != 0 {
		t.Fatalf("queued = %q, want nothing for a whitespace-only brief", launcher.queued)
	}
	(*deferred)[0]()

	stored, ok := st.sessions[rec.ID]
	if !ok {
		t.Fatal("a failed start deleted the session the client already holds")
	}
	if stored.ProvisionState != domain.SessionProvisionFailed {
		t.Fatalf("provision state = %q, want failed", stored.ProvisionState)
	}
}

// Every workspace-scoped read answers SESSION_WORKSPACE_NOT_FOUND while the row
// claims no worktree. Waiting for the controller commit to publish it leaves the
// session lying about itself for the whole provider start, which is long enough
// for the desktop's bounded readiness poll to give up on a healthy session.
func TestSpawnAsyncChat_PublishesTheWorktreeBeforeTheController(t *testing.T) {
	launcher := &recordingLauncher{startErr: errors.New("provider is slow today")}
	m, st, _ := newChatManager(t, launcher)
	m.browserCapabilities = browsersvc.NewAuthority()
	deferred := deferredBackground(m)

	var publishedPath string
	launcher.beforeStart = func(start ChatStart) {
		publishedPath = st.sessions[start.SessionID].Metadata.WorkspacePath
	}
	rec, _, _, err := m.Spawn(context.Background(), asyncChatSpawnConfig("do the thing"))
	if err != nil {
		t.Fatalf("spawn: %v", err)
	}
	(*deferred)[0]()

	// The controller never started, so only the early publish can have made the
	// path visible to StartChat — exactly the window the desktop polls through.
	if publishedPath == "" {
		t.Fatal("the worktree was not published before controller startup")
	}
	stored := st.sessions[rec.ID]
	if stored.Metadata.WorkspacePath != "" || stored.Metadata.Branch != "" {
		t.Fatalf("failed session retained removed workspace metadata: %+v", stored.Metadata)
	}
	if stored.IsTerminated {
		t.Fatal("failed asynchronous session was hidden as terminated")
	}
}

func TestSpawnAsyncChat_DaemonShutdownCancelsAndWaitsForWorker(t *testing.T) {
	launcher := &recordingLauncher{}
	m, st, _ := newChatManager(t, launcher)
	m.browserCapabilities = browsersvc.NewAuthority()
	daemonCtx, cancelDaemon := context.WithCancel(context.Background())
	m.backgroundContext = daemonCtx
	deferred := deferredBackground(m)
	ws := m.workspace.(*fakeWorkspace)

	rec, _, _, err := m.Spawn(context.Background(), asyncChatSpawnConfig("do the thing"))
	if err != nil {
		t.Fatalf("spawn: %v", err)
	}
	cancelDaemon()
	go (*deferred)[0]()
	waitCtx, cancelWait := context.WithTimeout(context.Background(), time.Second)
	defer cancelWait()
	if err := m.WaitBackgroundWorkers(waitCtx); err != nil {
		t.Fatalf("wait background workers: %v", err)
	}
	if len(launcher.started) != 0 {
		t.Fatal("controller started after daemon shutdown")
	}
	if ws.destroyed != 1 {
		t.Fatalf("destroyed workspaces = %d, want 1", ws.destroyed)
	}
	if got := st.sessions[rec.ID].ProvisionState; got != domain.SessionProvisionFailed {
		t.Fatalf("provision state = %q after cancellation, want failed", got)
	}
}

func TestSpawnAsyncChat_ReadyWriteFailureMarksSessionFailed(t *testing.T) {
	launcher := &recordingLauncher{}
	m, st, _ := newChatManager(t, launcher)
	m.store = &failReadyProvisionStore{fakeStore: st}
	m.browserCapabilities = browsersvc.NewAuthority()
	deferred := deferredBackground(m)
	rec, _, _, err := m.Spawn(context.Background(), asyncChatSpawnConfig("do the thing"))
	if err != nil {
		t.Fatal(err)
	}
	(*deferred)[0]()
	stored := st.sessions[rec.ID]
	if stored.ProvisionState != domain.SessionProvisionFailed || !strings.Contains(stored.ProvisionError, "ready write failed") {
		t.Fatalf("ready write failure left session %+v", stored)
	}
	if got := runningProvisionStep(stored.ProvisionSteps); got != domain.SessionProvisionStepAgent {
		t.Fatalf("failed step = %q, want agent", got)
	}
}

func TestSpawnAsyncChat_FailedCleanupRetainsWorkspacePath(t *testing.T) {
	m, st, _ := newChatManager(t, &recordingLauncher{})
	m.browserCapabilities = browsersvc.NewAuthority()
	deferred := deferredBackground(m)
	ws := m.workspace.(*fakeWorkspace)
	ws.path = t.TempDir()
	ws.destroyErr = errors.New("dirty worktree")
	project := st.projects[string(chatTestProject)]
	project.Config.PostCreate = []string{"exit 3"}
	st.projects[string(chatTestProject)] = project
	rec, _, _, err := m.Spawn(context.Background(), asyncChatSpawnConfig("do the thing"))
	if err != nil {
		t.Fatal(err)
	}
	st.updateSessionErr = errors.New("full-row update rejected")
	(*deferred)[0]()
	stored := st.sessions[rec.ID]
	if stored.ProvisionState != domain.SessionProvisionFailed || stored.Metadata.WorkspacePath != ws.path {
		t.Fatalf("failed cleanup lost workspace: %+v", stored)
	}
}

func TestSpawnAsyncChat_WorktreeRecordFailurePreservesDirtyWorkspace(t *testing.T) {
	m, st, _ := newChatManager(t, &recordingLauncher{})
	m.browserCapabilities = browsersvc.NewAuthority()
	deferred := deferredBackground(m)
	project := st.projects[string(chatTestProject)]
	project.Kind = domain.ProjectKindWorkspace
	st.projects[string(chatTestProject)] = project
	ws := m.workspace.(*fakeWorkspace)
	ws.path = t.TempDir()
	ws.projectCreateInfo = ports.WorkspaceProjectInfo{
		Root:      ports.WorkspaceInfo{Path: ws.path, Branch: "ao/task", SessionID: "mer-1", ProjectID: chatTestProject},
		Worktrees: []ports.WorkspaceRepoInfo{{RepoName: domain.RootWorkspaceRepoName, Path: ws.path, Branch: "ao/task", SessionID: "mer-1", ProjectID: chatTestProject, RepoPath: project.Path}},
	}
	st.upsertWTErr = errors.New("record worktree failed")
	ws.destroyErr = ports.ErrWorkspaceDirty
	rec, _, _, err := m.Spawn(context.Background(), asyncChatSpawnConfig("do the thing"))
	if err != nil {
		t.Fatal(err)
	}
	(*deferred)[0]()
	stored := st.sessions[rec.ID]
	if stored.ProvisionState != domain.SessionProvisionFailed || stored.Metadata.WorkspacePath != ws.path {
		t.Fatalf("failed start lost dirty worktree: %+v", stored)
	}
}

func TestDestroySpawnWorkspace_FailedProjectCleanupRetainsWorktreeRows(t *testing.T) {
	m, st, _ := newChatManager(t, &recordingLauncher{})
	ws := m.workspace.(*fakeWorkspace)
	ws.destroyErr = errors.New("dirty worktree")
	info := ports.WorkspaceInfo{SessionID: "mer-1", Path: t.TempDir()}
	for _, repo := range []string{domain.RootWorkspaceRepoName, "api"} {
		if err := st.UpsertSessionWorktree(context.Background(), domain.SessionWorktreeRecord{
			SessionID: info.SessionID, RepoName: repo, WorktreePath: filepath.Join(info.Path, repo),
		}); err != nil {
			t.Fatal(err)
		}
	}
	project := &ports.WorkspaceProjectInfo{Root: info}
	if m.destroySpawnWorkspace(context.Background(), info, project) {
		t.Fatal("failed workspace cleanup reported success")
	}
	rows, err := st.ListSessionWorktrees(context.Background(), info.SessionID)
	if err != nil || len(rows) != 2 {
		t.Fatalf("preserved workspace rows = %v, %v; want root and child", rows, err)
	}
}

func TestSpawnAsyncChat_KillFencesWorkspacePublicationAndControllerStart(t *testing.T) {
	launcher := &recordingLauncher{}
	m, st, _ := newChatManager(t, launcher)
	m.browserCapabilities = browsersvc.NewAuthority()
	blockingStore := &blockingWorkspacePublishStore{
		fakeStore: st,
		entered:   make(chan context.Context, 1),
		release:   make(chan struct{}),
	}
	m.store = blockingStore
	deferred := deferredBackground(m)
	ws := m.workspace.(*fakeWorkspace)

	rec, _, _, err := m.Spawn(context.Background(), asyncChatSpawnConfig("do the thing"))
	if err != nil {
		t.Fatalf("spawn: %v", err)
	}
	go (*deferred)[0]()
	workerCtx := <-blockingStore.entered
	type killResult struct {
		freed bool
		err   error
	}
	killed := make(chan killResult, 1)
	go func() {
		freed, killErr := m.Kill(context.Background(), rec.ID)
		killed <- killResult{freed: freed, err: killErr}
	}()
	select {
	case <-workerCtx.Done():
	case <-time.After(time.Second):
		t.Fatal("Kill did not cancel the provisioning worker")
	}
	close(blockingStore.release)
	result := <-killed
	if result.err != nil {
		t.Fatalf("kill: %v", result.err)
	}
	if result.freed {
		t.Fatal("Kill reported freeing a workspace already reclaimed by provisioning")
	}
	stored := st.sessions[rec.ID]
	if !stored.IsTerminated {
		t.Fatal("killed session was resurrected")
	}
	if stored.ProvisionState.IsProvisioning() {
		t.Fatal("killed session still reads as starting")
	}
	if stored.Metadata.WorkspacePath != "" {
		t.Fatalf("killed session retained workspace %q", stored.Metadata.WorkspacePath)
	}
	if len(launcher.started) != 0 {
		t.Fatal("controller started after Kill")
	}
	if ws.destroyed != 1 {
		t.Fatalf("destroyed workspaces = %d, want 1", ws.destroyed)
	}
}

func TestSpawnAsyncChat_PreparedProvisionFailureClearsRemovedWorkspace(t *testing.T) {
	launcher := &recordingLauncher{}
	m, st, _ := newChatManager(t, launcher)
	m.browserCapabilities = browsersvc.NewAuthority()
	ws := m.workspace.(*fakeWorkspace)
	ws.path = t.TempDir()
	project := st.projects[string(chatTestProject)]
	project.Config.PostCreate = []string{"exit 3"}
	st.projects[string(chatTestProject)] = project
	m.runBackground = func(work func()) { work() }
	token, err := m.PrepareTaskWorkspace(context.Background(), project)
	if err != nil {
		t.Fatal(err)
	}
	deferred := deferredBackground(m)
	cfg := asyncChatSpawnConfig("do the thing")
	cfg.TaskPreparation = token
	rec, _, _, err := m.Spawn(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	(*deferred)[0]()

	stored := st.sessions[rec.ID]
	if stored.ProvisionState != domain.SessionProvisionFailed {
		t.Fatalf("provision state = %q, want failed", stored.ProvisionState)
	}
	if stored.Metadata.WorkspacePath != "" || stored.Metadata.Branch != "" {
		t.Fatalf("failed prepared session retained removed workspace: %+v", stored.Metadata)
	}
	if stored.IsTerminated {
		t.Fatal("failed prepared session was hidden as terminated")
	}
}

// A restart leaves nothing behind that could finish a background start, so a
// row left mid-start must not read as "still starting" forever.
func TestFailInterruptedProvisioning(t *testing.T) {
	m, st, _ := newChatManager(t, &recordingLauncher{})
	st.sessions["mer-1"] = domain.SessionRecord{
		ID: "mer-1", ProjectID: chatTestProject, Kind: domain.KindWorker,
		Mode: domain.SessionModeChat, ProvisionState: domain.SessionProvisionProvisioning,
	}
	st.sessions["mer-2"] = domain.SessionRecord{
		ID: "mer-2", ProjectID: chatTestProject, Kind: domain.KindWorker,
		Mode: domain.SessionModeChat, ProvisionState: domain.SessionProvisionReady,
	}

	if err := m.FailInterruptedProvisioning(context.Background()); err != nil {
		t.Fatalf("fail interrupted: %v", err)
	}
	if got := st.sessions["mer-1"].ProvisionState; got != domain.SessionProvisionFailed {
		t.Fatalf("interrupted session = %q, want failed", got)
	}
	if st.sessions["mer-1"].ProvisionError == "" {
		t.Fatal("interrupted session has no explanation")
	}
	if got := st.sessions["mer-2"].ProvisionState; got != domain.SessionProvisionReady {
		t.Fatalf("healthy session = %q, want untouched", got)
	}
}

// A session whose asynchronous start was interrupted has no workspace path —
// the same shape as the phantom seed rows reconcile now cleans up. It must not
// be cleaned up: the user can see it, its failure explains itself, and its
// queued messages are still in it. An empty brief makes this sharpest, because
// that row also still matches the seed-state predicate that rollback deletes on.
func TestReconcileLive_KeepsAnInterruptedAsyncSpawn(t *testing.T) {
	m, st, _ := newChatManager(t, &recordingLauncher{})
	st.sessions["mer-1"] = domain.SessionRecord{
		ID: "mer-1", ProjectID: chatTestProject, Kind: domain.KindWorker,
		Mode: domain.SessionModeChat, ProvisionState: domain.SessionProvisionFailed,
		ProvisionError: "Orchestrator restarted before this session finished starting",
	}

	if err := m.reconcileLive(context.Background(), st.sessions["mer-1"]); err != nil {
		t.Fatalf("reconcile: %v", err)
	}

	stored, ok := st.sessions["mer-1"]
	if !ok {
		t.Fatal("reconcile deleted a failed asynchronous spawn the user can still see")
	}
	if stored.ProvisionState != domain.SessionProvisionFailed {
		t.Fatalf("provision state = %q, want the failure preserved", stored.ProvisionState)
	}
}

// A session is on screen and typeable before its worktree exists, so a file
// attached to a message typed in that window has nowhere to be written. It goes
// to canonical storage and must be in the worktree before the agent can read
// the turn that names it.
func TestStageAttachments_DuringProvisioningLandsInTheWorktree(t *testing.T) {
	dataDir := t.TempDir()
	workspaceDir := t.TempDir()
	st := newFakeStore()
	st.projects[string(chatTestProject)] = domain.ProjectRecord{
		ID: string(chatTestProject), Config: testRoleAgents(),
	}
	launcher := &recordingLauncher{}
	m := New(Deps{
		Runtime:   &fakeRuntime{},
		Agents:    fakeAgents{},
		Workspace: &fakeWorkspace{path: workspaceDir},
		Store:     st,
		Messenger: &fakeMessenger{},
		Chat:      launcher,
		Lifecycle: &fakeLCM{store: st},
		DataDir:   dataDir,
		LookPath:  func(string) (string, error) { return "/bin/true", nil },
	})
	m.browserCapabilities = browsersvc.NewAuthority()
	deferred := deferredBackground(m)

	rec, _, _, err := m.Spawn(context.Background(), asyncChatSpawnConfig("look at this"))
	if err != nil {
		t.Fatalf("spawn: %v", err)
	}

	// The worktree does not exist yet — this is the window the old code refused.
	refs, err := m.StageAttachments(context.Background(), rec.ID, []ports.SpawnAttachment{
		{Ext: ".png", Data: []byte("not really a png")},
	})
	if err != nil {
		t.Fatalf("stage while provisioning: %v", err)
	}
	if len(refs) != 1 || !strings.HasPrefix(refs[0], attachmentsDir+"/") {
		t.Fatalf("refs = %v, want one worktree-relative path", refs)
	}

	(*deferred)[0]()

	landed := filepath.Join(workspaceDir, filepath.FromSlash(refs[0]))
	body, err := os.ReadFile(landed)
	if err != nil {
		t.Fatalf("attachment never reached the worktree at %s: %v", refs[0], err)
	}
	if string(body) != "not really a png" {
		t.Fatalf("attachment content = %q", body)
	}
}

func TestStageAttachments_AtWorkspacePublicationLandsInTheWorktree(t *testing.T) {
	dataDir := t.TempDir()
	workspaceDir := t.TempDir()
	st := newFakeStore()
	st.projects[string(chatTestProject)] = domain.ProjectRecord{
		ID: string(chatTestProject), Config: testRoleAgents(),
	}
	blockingStore := &blockingWorkspacePublishStore{
		fakeStore: st,
		entered:   make(chan context.Context, 1),
		release:   make(chan struct{}),
	}
	m := New(Deps{
		Runtime: &fakeRuntime{}, Agents: fakeAgents{},
		Workspace: &fakeWorkspace{path: workspaceDir}, Store: blockingStore,
		Messenger: &fakeMessenger{}, Chat: &recordingLauncher{},
		Lifecycle: &fakeLCM{store: st}, DataDir: dataDir,
		LookPath: func(string) (string, error) { return "/bin/true", nil },
	})
	m.browserCapabilities = browsersvc.NewAuthority()
	deferred := deferredBackground(m)
	rec, _, _, err := m.Spawn(context.Background(), asyncChatSpawnConfig("look at this"))
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{})
	go func() { (*deferred)[0](); close(done) }()
	<-blockingStore.entered
	refs, err := m.StageAttachments(context.Background(), rec.ID, []ports.SpawnAttachment{{Ext: ".png", Data: []byte("image")}})
	if err != nil {
		t.Fatal(err)
	}
	close(blockingStore.release)
	<-done
	if _, err := os.Stat(filepath.Join(workspaceDir, filepath.FromSlash(refs[0]))); err != nil {
		t.Fatalf("attachment staged at publication is missing from worktree: %v", err)
	}
}

// recordingProvisionStepsStore keeps every checklist the start publishes.
type recordingProvisionStepsStore struct {
	*fakeStore
	published [][]domain.SessionProvisionStep
}

func (s *recordingProvisionStepsStore) SetSessionProvisionSteps(ctx context.Context, id domain.SessionID, steps []domain.SessionProvisionStep, now time.Time) error {
	s.published = append(s.published, append([]domain.SessionProvisionStep(nil), steps...))
	return s.fakeStore.SetSessionProvisionSteps(ctx, id, steps, now)
}

func provisionStepIDs(steps []domain.SessionProvisionStep) []domain.SessionProvisionStepID {
	ids := make([]domain.SessionProvisionStepID, len(steps))
	for i, step := range steps {
		ids[i] = step.ID
	}
	return ids
}

func runningProvisionStep(steps []domain.SessionProvisionStep) domain.SessionProvisionStepID {
	for _, step := range steps {
		if step.Status == domain.SessionProvisionStepRunning {
			return step.ID
		}
	}
	return ""
}

// The chat surface draws a start as a checklist. Each stage must run in order,
// hand over to the next in the same write, and end done with both times set.
func TestSpawnAsyncChat_PublishesStartChecklist(t *testing.T) {
	launcher := &recordingLauncher{}
	m, st, _ := newChatManager(t, launcher)
	recorder := &recordingProvisionStepsStore{fakeStore: st}
	m.store = recorder
	m.browserCapabilities = browsersvc.NewAuthority()
	m.workspace.(*fakeWorkspace).path = t.TempDir()
	project := st.projects[string(chatTestProject)]
	project.Config.PostCreate = []string{"true"}
	st.projects[string(chatTestProject)] = project
	deferred := deferredBackground(m)

	rec, _, _, err := m.Spawn(context.Background(), asyncChatSpawnConfig("do the thing"))
	if err != nil {
		t.Fatal(err)
	}
	(*deferred)[0]()

	want := []domain.SessionProvisionStepID{
		domain.SessionProvisionStepFetch, domain.SessionProvisionStepWorktree,
		domain.SessionProvisionStepSetup, domain.SessionProvisionStepAgent,
	}
	var running []domain.SessionProvisionStepID
	for _, steps := range recorder.published {
		running = append(running, runningProvisionStep(steps))
	}
	if !slices.Equal(running, append(want, "")) {
		t.Fatalf("running step per write = %q, want %q then none", running, want)
	}
	stored := st.sessions[rec.ID]
	if got := provisionStepIDs(stored.ProvisionSteps); !slices.Equal(got, want) {
		t.Fatalf("steps = %q, want %q", got, want)
	}
	for _, step := range stored.ProvisionSteps {
		if step.Status != domain.SessionProvisionStepDone || step.StartedAt == nil || step.EndedAt == nil || step.EndedAt.Before(*step.StartedAt) {
			t.Fatalf("step %q = %+v, want done with start and end", step.ID, step)
		}
	}
	if stored.ProvisionState != domain.SessionProvisionReady {
		t.Fatalf("provision state = %q, want ready", stored.ProvisionState)
	}
}

// A failed start leaves the stage it stopped in running; the session's failed
// state is what marks that stage as the one that failed.
func TestSpawnAsyncChat_FailedStartLeavesItsStageRunning(t *testing.T) {
	launcher := &recordingLauncher{}
	m, st, _ := newChatManager(t, launcher)
	m.browserCapabilities = browsersvc.NewAuthority()
	m.workspace.(*fakeWorkspace).createErr = errors.New("branch already checked out")
	deferred := deferredBackground(m)

	rec, _, _, err := m.Spawn(context.Background(), asyncChatSpawnConfig("do the thing"))
	if err != nil {
		t.Fatal(err)
	}
	(*deferred)[0]()

	stored := st.sessions[rec.ID]
	if stored.ProvisionState != domain.SessionProvisionFailed {
		t.Fatalf("provision state = %q, want failed", stored.ProvisionState)
	}
	if got := runningProvisionStep(stored.ProvisionSteps); got != domain.SessionProvisionStepWorktree {
		t.Fatalf("running step = %q, want the worktree stage that failed (steps %+v)", got, stored.ProvisionSteps)
	}
	if agent := stored.ProvisionSteps[len(stored.ProvisionSteps)-1]; agent.Status != domain.SessionProvisionStepPending {
		t.Fatalf("agent step = %+v, want pending", agent)
	}
}

// A worktree prepared while the task was written has no fetch of its own, and
// a project without post-create commands has no setup stage.
func TestSpawnAsyncChat_PreparedWorktreeChecklistSkipsFetch(t *testing.T) {
	launcher := &recordingLauncher{}
	m, st, _ := newChatManager(t, launcher)
	m.browserCapabilities = browsersvc.NewAuthority()
	m.workspace.(*fakeWorkspace).path = t.TempDir()
	m.runBackground = func(work func()) { work() }
	token, err := m.PrepareTaskWorkspace(context.Background(), st.projects[string(chatTestProject)])
	if err != nil {
		t.Fatal(err)
	}
	deferred := deferredBackground(m)
	cfg := asyncChatSpawnConfig("do the thing")
	cfg.TaskPreparation = token

	rec, _, _, err := m.Spawn(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	(*deferred)[0]()

	want := []domain.SessionProvisionStepID{domain.SessionProvisionStepWorktree, domain.SessionProvisionStepAgent}
	if got := provisionStepIDs(st.sessions[rec.ID].ProvisionSteps); !slices.Equal(got, want) {
		t.Fatalf("steps = %q, want %q", got, want)
	}
}

func TestSpawnOrchestratorPrefersAsyncChat(t *testing.T) {
	testAsyncChatAnswersBeforeWorkspaceAndController(t, domain.KindOrchestrator)
}

func TestSpawnOrchestratorFallsBackToTerminalWhenChatUnsupported(t *testing.T) {
	launcher := &recordingLauncher{preflightErr: ports.ErrChatUnsupported}
	m, _, rt := newChatManager(t, launcher)
	cfg := asyncChatSpawnConfig("")
	cfg.Kind = domain.KindOrchestrator
	cfg.RequestedMode = ""
	rec, _, _, err := m.Spawn(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	if rec.Mode != domain.SessionModeTUI || rt.created != 1 {
		t.Fatalf("mode/runtime = %s/%d", rec.Mode, rt.created)
	}
	if len(launcher.started) != 0 {
		t.Fatal("unsupported Chat launched a controller")
	}
}

func TestSpawnOrchestratorAsyncFailurePreservesSessionForRetry(t *testing.T) {
	testResumeFailedAsyncChatSpawn(t, domain.KindOrchestrator)
}

// The provision observer is how ao.sessions.spawned learns when an
// asynchronous start became usable or failed: it must see provisioning while
// the request is live, then exactly the settled state, with the failure cause.
func TestAsyncChatSpawnReportsProvisionStatesToTheObserver(t *testing.T) {
	for _, tc := range []struct {
		name      string
		createErr error
		want      []domain.SessionProvisionState
	}{
		{"ready", nil, []domain.SessionProvisionState{domain.SessionProvisionProvisioning, domain.SessionProvisionReady}},
		{"failed", errors.New("branch already checked out"), []domain.SessionProvisionState{domain.SessionProvisionProvisioning, domain.SessionProvisionFailed}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			m, _, _ := newChatManager(t, &recordingLauncher{})
			m.browserCapabilities = browsersvc.NewAuthority()
			deferred := deferredBackground(m)
			m.workspace.(*fakeWorkspace).createErr = tc.createErr
			type requestKey struct{}
			var states []domain.SessionProvisionState
			var causes []error
			var requestBound []bool
			m.SetProvisionObserver(func(ctx context.Context, _ domain.SessionRecord, state domain.SessionProvisionState, cause error) {
				states, causes = append(states, state), append(causes, cause)
				requestBound = append(requestBound, ctx.Value(requestKey{}) != nil)
			})
			if _, _, _, err := m.Spawn(context.WithValue(context.Background(), requestKey{}, true), asyncChatSpawnConfig("do the thing")); err != nil {
				t.Fatalf("spawn: %v", err)
			}
			(*deferred)[0]()
			if !slices.Equal(states, tc.want) {
				t.Fatalf("states = %v, want %v", states, tc.want)
			}
			if !requestBound[0] {
				t.Fatal("provisioning must be observed on the request context")
			}
			if tc.createErr != nil && !errors.Is(causes[1], ErrWorkspaceCreate) {
				t.Fatalf("failure cause = %v, want the workspace stage error", causes[1])
			}
		})
	}
}

// Killing a session mid-start cancels its background start. The provision
// observer must see that as a cancellation, not a launch failure.
func TestKillDuringAsyncChatStartReportsCancellationToTheObserver(t *testing.T) {
	m, _, _ := newChatManager(t, &recordingLauncher{})
	m.browserCapabilities = browsersvc.NewAuthority()
	deferred := deferredBackground(m)
	var failedCauses []error
	m.SetProvisionObserver(func(_ context.Context, _ domain.SessionRecord, state domain.SessionProvisionState, cause error) {
		if state == domain.SessionProvisionFailed {
			failedCauses = append(failedCauses, cause)
		}
	})
	rec, _, _, err := m.Spawn(context.Background(), asyncChatSpawnConfig("do the thing"))
	if err != nil {
		t.Fatalf("spawn: %v", err)
	}
	// Kill cancels the background start (cancelAsyncChatSpawn) and waits for
	// it; cancel it the same way, let the start observe that, then kill.
	m.asyncChatSpawnsMu.Lock()
	run := m.asyncChatSpawns[rec.ID]
	m.asyncChatSpawnsMu.Unlock()
	if run == nil {
		t.Fatal("no background start registered")
	}
	run.cancel()
	(*deferred)[0]()
	if _, err := m.Kill(context.Background(), rec.ID); err != nil {
		t.Fatalf("kill: %v", err)
	}
	if len(failedCauses) == 0 {
		t.Fatal("no failed provision state was observed")
	}
	for _, cause := range failedCauses {
		if !errors.Is(cause, context.Canceled) {
			t.Fatalf("failed cause = %v, want a cancellation", cause)
		}
	}
}

// A start left provisioning with no background run (cancelled before it began)
// is marked failed as a cancellation too.
func TestCancelWithoutBackgroundRunReportsCancellation(t *testing.T) {
	m, st, _ := newChatManager(t, &recordingLauncher{})
	var cause error
	m.SetProvisionObserver(func(_ context.Context, _ domain.SessionRecord, state domain.SessionProvisionState, c error) {
		if state == domain.SessionProvisionFailed {
			cause = c
		}
	})
	st.sessions["s-1"] = domain.SessionRecord{ID: "s-1", ProvisionState: domain.SessionProvisionProvisioning}
	if err := m.cancelAsyncChatSpawn(context.Background(), "s-1"); err != nil {
		t.Fatalf("cancel: %v", err)
	}
	if !errors.Is(cause, context.Canceled) {
		t.Fatalf("cause = %v, want context.Canceled", cause)
	}
}

type failAsyncSeedStore struct{ *fakeStore }

func (s *failAsyncSeedStore) CreateSession(context.Context, domain.SessionRecord) (domain.SessionRecord, error) {
	return domain.SessionRecord{}, errors.New("seed failed")
}

func TestSpawnAsyncTelemetryRequiresAcceptedBackgroundStart(t *testing.T) {
	for _, failSeed := range []bool{true, false} {
		t.Run(fmt.Sprint(failSeed), func(t *testing.T) {
			m, st, _ := newChatManager(t, &recordingLauncher{})
			deferredBackground(m)
			if failSeed {
				m.store = &failAsyncSeedStore{st}
			}
			ctx, trace := WithSpawnTrace(t.Context())
			_, _, _, err := m.Spawn(ctx, asyncChatSpawnConfig(""))
			if (err != nil) != failSeed {
				t.Fatalf("spawn error = %v", err)
			}
			facts := trace.Facts()
			if facts.Mode != domain.SessionModeChat || facts.Async == failSeed {
				t.Fatalf("launch facts = %+v, seed failure %v", facts, failSeed)
			}
		})
	}
}
