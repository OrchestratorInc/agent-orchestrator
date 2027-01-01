package sessionmanager

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/commandcode"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/pricing"
	browsersvc "github.com/aoagents/agent-orchestrator/backend/internal/service/browser"
	"github.com/aoagents/agent-orchestrator/backend/pkg/agentcreds"
)

type recordingBrowserAuthority struct {
	authority *browsersvc.Authority
	tokens    []string
}

func (r *recordingBrowserAuthority) Issue(id domain.SessionID) (string, string, error) {
	token, verifier, err := r.authority.Issue(id)
	if err == nil {
		r.tokens = append(r.tokens, token)
	}
	return token, verifier, err
}

// newChatManager mirrors newManager() with a chat launcher injected, so both
// branches can be exercised against the same fakes.
func newChatManager(t testing.TB, chat ChatLauncher) (*Manager, *fakeStore, *fakeRuntime) {
	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer", Config: testRoleAgents()}
	rt := &fakeRuntime{}
	lookPath := func(string) (string, error) { return "/bin/true", nil }
	m := New(Deps{
		Runtime:   rt,
		Agents:    fakeAgents{},
		Workspace: &fakeWorkspace{},
		Store:     st,
		Messenger: &fakeMessenger{},
		Chat:      chat,
		Lifecycle: &fakeLCM{store: st},
		DataDir:   t.TempDir(),
		LookPath:  lookPath,
	})
	m.taskNamingDelay = 0
	return m, st, rt
}

const chatTestProject = domain.ProjectID("mer")

type fixedSessionModeDefaults domain.SessionMode

func (d fixedSessionModeDefaults) DefaultSessionMode(context.Context) domain.SessionMode {
	return domain.SessionMode(d)
}

func (fixedSessionModeDefaults) DefaultPermissions(context.Context, domain.AgentHarness) domain.PermissionMode {
	return ""
}

// The load-bearing property of the split: exactly one controller starts. A chat
// spawn must not touch the terminal runtime, and a TUI spawn must not touch the
// chat launcher. Anything else means two writers on one conversation.

type recordingLauncher struct {
	// Empty preserves the default identity used by ordinary Chat fixtures.
	providerConversationID string

	permissionModes  []ports.PermissionMode
	preflightErr     error
	startErr         error
	turnErr          error
	live             bool
	beforeStart      func(ChatStart)
	afterReady       func()
	providerBoundary *domain.ConversationBranch
	liveReconnect    bool
	conversation     domain.ConversationRecord

	preflighted          []domain.AgentHarness
	preflightPermissions []ports.PermissionMode
	started              []ChatStart
	turns                []string
	// relayed is what arrived through Manager.Send rather than as an initial
	// prompt, kept separate so a test can tell the two apart.
	relayed             []string
	relayOptions        []ports.MessageDeliveryOptions
	relayIDs            []string
	stopped             []domain.SessionID
	backgroundHarnesses []domain.AgentHarness
	background          []ports.ChatStartConfig
	backgroundPrompts   []string
	backgroundContent   [][]ports.ChatContent
	armed               []domain.SessionID
	armPolicy           []domain.SessionInterfaceTransitionPolicy
	prepared            []domain.SessionID
	preparePolicy       []domain.SessionInterfaceTransitionPolicy
	aborted             []domain.SessionID

	// The asynchronous spawn path records the opening prompt instead of sending
	// it, then drains once the controller is live.
	queued        []string
	queuedSenders []ports.PromptSender
	queueErr      error
	drainErr      error
	drained       []domain.SessionID
}

func (l *recordingLauncher) QueueChatPrompt(_ context.Context, _ domain.SessionID, text string, sender ports.PromptSender) (string, error) {
	if l.queueErr != nil {
		return "", l.queueErr
	}
	l.queued = append(l.queued, text)
	l.queuedSenders = append(l.queuedSenders, sender)
	return "turn-1", nil
}

func (l *recordingLauncher) DrainChatQueue(_ context.Context, id domain.SessionID) error {
	l.drained = append(l.drained, id)
	return l.drainErr
}

type historicalChatRestoreStore struct {
	*transitionStore
	conversation    domain.ConversationRecord
	activeBranch    domain.ConversationBranch
	conversationErr error
}

func (s *historicalChatRestoreStore) ConversationForSession(
	_ context.Context,
	id domain.SessionID,
) (domain.ConversationRecord, error) {
	if s.conversationErr != nil {
		return domain.ConversationRecord{}, s.conversationErr
	}
	if s.conversation.SessionID != id {
		return domain.ConversationRecord{}, domain.ErrNoConversation
	}
	return s.conversation, nil
}

func (s *historicalChatRestoreStore) ConversationBranch(
	_ context.Context,
	conversationID, branchID string,
) (domain.ConversationBranch, error) {
	if s.activeBranch.ConversationID != conversationID || s.activeBranch.ID != branchID {
		return domain.ConversationBranch{}, domain.ErrNoConversationBranch
	}
	return s.activeBranch, nil
}

func (l *recordingLauncher) SupportsChat(_ domain.AgentHarness) bool { return true }

func (l *recordingLauncher) PermissionModes(context.Context, domain.AgentHarness) ([]ports.PermissionMode, error) {
	if l.permissionModes != nil {
		return l.permissionModes, nil
	}
	return ports.PermissionModesStrictestFirst, nil
}

func (l *recordingLauncher) PreflightChat(
	_ context.Context,
	harness domain.AgentHarness,
	permissions ports.PermissionMode,
) error {
	l.preflighted = append(l.preflighted, harness)
	l.preflightPermissions = append(l.preflightPermissions, permissions)
	if l.permissionModes != nil && !slices.Contains(l.permissionModes, permissions) {
		return ports.ErrChatPermissionModeUnsupported
	}
	return l.preflightErr
}

func prepareTestChatStart(ctx context.Context, cfg ChatStart) (ChatStart, error) {
	if cfg.PrepareControllerEnv == nil {
		return cfg, nil
	}
	env, err := cfg.PrepareControllerEnv(ctx, cfg.ExpectedControllerOwner)
	if err != nil {
		return cfg, err
	}
	cfg.Env = env
	return cfg, nil
}

func (l *recordingLauncher) StartChat(ctx context.Context, cfg ChatStart) (ChatStarted, error) {
	var err error
	cfg, err = prepareTestChatStart(ctx, cfg)
	if err != nil {
		return ChatStarted{}, err
	}
	l.started = append(l.started, cfg)
	if l.beforeStart != nil {
		l.beforeStart(cfg)
	}
	if l.startErr != nil {
		return ChatStarted{}, l.startErr
	}
	started := ChatStarted{
		Conversation:           l.conversation,
		LiveReconnect:          l.liveReconnect,
		ProviderConversationID: "thread-1",
		ControllerGeneration:   "gen-1",
		ProviderBoundary:       l.providerBoundary,
	}
	if l.providerConversationID != "" {
		started.ProviderConversationID = l.providerConversationID
	}
	if cfg.ControllerGeneration != "" {
		started.ControllerGeneration = cfg.ControllerGeneration
	}
	if cfg.ControllerReady != nil {
		if _, err := cfg.ControllerReady(started); err != nil {
			return ChatStarted{}, err
		}
	}
	if l.afterReady != nil {
		l.afterReady()
	}
	return started, nil
}

func (l *recordingLauncher) StartChatTurn(_ context.Context, _ domain.SessionID, text string, _ ports.PromptSender) (string, error) {
	l.turns = append(l.turns, text)
	return "turn-1", l.turnErr
}

func (l *recordingLauncher) RelaySessionChatTurn(_ context.Context, _ domain.SessionID, text, clientMessageID string, options ports.MessageDeliveryOptions) (string, error) {
	l.relayed = append(l.relayed, text)
	l.relayIDs = append(l.relayIDs, clientMessageID)
	l.relayOptions = append(l.relayOptions, options)
	return "turn-relay", l.turnErr
}

func (l *recordingLauncher) StopChat(_ context.Context, id domain.SessionID) error { //nolint:unparam // implements the launcher interface

	l.stopped = append(l.stopped, id)
	return nil
}

func (l *recordingLauncher) HasLiveChatController(domain.SessionID) bool {
	return l.live
}

func (l *recordingLauncher) RunBackgroundTask(_ context.Context, harness domain.AgentHarness, cfg ports.ChatStartConfig, prompt string, content ...ports.ChatContent) (string, error) {
	l.backgroundHarnesses = append(l.backgroundHarnesses, harness)
	l.background = append(l.background, cfg)
	l.backgroundPrompts = append(l.backgroundPrompts, prompt)
	l.backgroundContent = append(l.backgroundContent, content)
	return "Generated title", nil
}

func (l *recordingLauncher) ArmChatHandoff(_ context.Context, id domain.SessionID, policy domain.SessionInterfaceTransitionPolicy) error {
	l.armed = append(l.armed, id)
	l.armPolicy = append(l.armPolicy, policy)
	return nil
}

func (l *recordingLauncher) PrepareChatHandoff(_ context.Context, id domain.SessionID, policy domain.SessionInterfaceTransitionPolicy) error {
	l.prepared = append(l.prepared, id)
	l.preparePolicy = append(l.preparePolicy, policy)
	return nil
}

func (l *recordingLauncher) AbortChatHandoff(id domain.SessionID) {
	l.aborted = append(l.aborted, id)
}

func TestRunBackgroundTaskUsesResolvedWorkerHarnessAndConfig(t *testing.T) {
	launcher := &recordingLauncher{}
	m, st, _ := newChatManager(t, launcher)
	m.dataDir = t.TempDir()
	project := st.projects[string(chatTestProject)]
	project.Config.Env = map[string]string{"PROJECT_TOKEN": "secret"}
	st.projects[string(chatTestProject)] = project
	rec := domain.SessionRecord{
		ID:        "mer-1",
		ProjectID: chatTestProject,
		Kind:      domain.KindWorker,
		Harness:   domain.HarnessCursor,
		Metadata: domain.SessionMetadata{
			WorkspacePath: "/ws/mer-1",
			Model:         "selected-model",
			Effort:        "xhigh",
			Permissions:   ports.PermissionModeAcceptEdits,
		},
	}
	st.sessions[rec.ID] = rec

	got, err := m.RunBackgroundTask(context.Background(), rec.ID, "title only", "Fix the renderer")
	if err != nil || got != "Generated title" {
		t.Fatalf("RunBackgroundTask = %q, %v", got, err)
	}
	if len(launcher.background) != 1 {
		t.Fatalf("background calls = %d, want 1", len(launcher.background))
	}
	task := launcher.background[0]
	if launcher.backgroundHarnesses[0] != rec.Harness || task.WorkspacePath == rec.Metadata.WorkspacePath ||
		task.Model != rec.Metadata.Model || task.Effort != "" || task.Permissions != ports.PermissionModeAcceptEdits {
		t.Fatalf("background task = %#v", task)
	}
	if _, err := os.Stat(task.WorkspacePath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("temporary workspace still exists: %v", err)
	}
	if task.SystemPrompt != "title only" || launcher.backgroundPrompts[0] != "Fix the renderer" {
		t.Fatalf("background prompt/env = %#v", task)
	}
	if _, ok := task.Env["PROJECT_TOKEN"]; ok {
		t.Fatalf("background task inherited project secrets: %#v", task.Env)
	}
	if _, ok := task.Env[EnvSessionID]; ok {
		t.Fatalf("background task inherited %s: %#v", EnvSessionID, task.Env)
	}
	if worker := st.sessions[rec.ID]; worker.Metadata.Model != rec.Metadata.Model || worker.Metadata.Effort != rec.Metadata.Effort {
		t.Fatalf("background task changed worker model/effort: %#v", worker.Metadata)
	}
}

func TestBackgroundTaskPermissionsKeepNativeDriversCompatible(t *testing.T) {
	for _, harness := range []domain.AgentHarness{domain.HarnessKimi, domain.HarnessGrok} {
		if got := backgroundTaskPermissions(harness); got != ports.PermissionModeDefault {
			t.Fatalf("%s permissions = %q, want default", harness, got)
		}
	}
	if got := backgroundTaskPermissions(domain.HarnessCodex); got != ports.PermissionModeAcceptEdits {
		t.Fatalf("Codex permissions = %q, want accept-edits", got)
	}
}

func TestGrokChatSpawnUsesOnlyExplicitEffort(t *testing.T) {
	for _, tt := range []struct {
		name       string
		roleEffort string
		requested  ports.AgentConfig
		override   bool
		want       string
	}{
		{name: "project effort"},
		{name: "matching role effort", roleEffort: "xhigh"},
		{name: "unflagged request effort", requested: ports.AgentConfig{Effort: "max"}},
		{name: "model change", requested: ports.AgentConfig{Model: "grok-4.5"}},
		{name: "explicit effort", requested: ports.AgentConfig{Effort: "low"}, override: true, want: "low"},
		{name: "explicit effort stays subject to ACP validation", requested: ports.AgentConfig{Effort: "max"}, override: true, want: "max"},
		{name: "explicit provider default", roleEffort: "xhigh", override: true},
	} {
		t.Run(tt.name, func(t *testing.T) {
			launcher := &recordingLauncher{}
			m, st, _ := newChatManager(t, launcher)
			project := st.projects[string(chatTestProject)]
			project.Config.AgentConfig.Effort = "max"
			project.Config.Worker = domain.RoleOverride{
				Harness: domain.HarnessGrok, AgentConfig: domain.AgentConfig{Effort: tt.roleEffort},
			}
			st.projects[string(chatTestProject)] = project

			rec, _, _, err := m.Spawn(t.Context(), ports.SpawnConfig{
				ProjectID: chatTestProject, Kind: domain.KindWorker, Harness: domain.HarnessGrok,
				RequestedMode: domain.SessionModeChat, AgentConfig: tt.requested, EffortOverride: tt.override,
			})
			if err != nil {
				t.Fatalf("Spawn: %v", err)
			}
			if len(launcher.started) != 1 {
				t.Fatalf("Chat starts = %d, want 1", len(launcher.started))
			}
			if rec.Metadata.Effort != tt.want || launcher.started[0].Effort != tt.want {
				t.Fatalf("effort metadata/start = %q/%q, want %q", rec.Metadata.Effort, launcher.started[0].Effort, tt.want)
			}
		})
	}
}

func TestChatSpawnPersistsResolvedEffort(t *testing.T) {
	for _, tt := range []struct {
		name     string
		override bool
		want     string
	}{
		{name: "project default", want: "high"},
		{name: "explicit provider default", override: true},
	} {
		t.Run(tt.name, func(t *testing.T) {
			launcher := &recordingLauncher{}
			m, st, _ := newChatManager(t, launcher)
			project := st.projects[string(chatTestProject)]
			project.Config.AgentConfig.Effort = "high"
			st.projects[string(chatTestProject)] = project

			rec, _, _, err := m.Spawn(context.Background(), ports.SpawnConfig{
				ProjectID: chatTestProject, Kind: domain.KindWorker, Harness: domain.HarnessCodex,
				RequestedMode: domain.SessionModeChat, EffortOverride: tt.override,
			})
			if err != nil {
				t.Fatalf("Spawn: %v", err)
			}
			if rec.Metadata.Effort != tt.want || launcher.started[0].Effort != tt.want {
				t.Fatalf("effort metadata/start = %q/%q, want %q", rec.Metadata.Effort, launcher.started[0].Effort, tt.want)
			}
		})
	}
}

type generationClaimFailureLauncher struct {
	*recordingLauncher
	store      *fakeStore
	generation string
	err        error
}

func (l *generationClaimFailureLauncher) StartChat(ctx context.Context, cfg ChatStart) (ChatStarted, error) {
	var prepareErr error
	cfg, prepareErr = prepareTestChatStart(ctx, cfg)
	if prepareErr != nil {
		return ChatStarted{}, prepareErr
	}
	l.started = append(l.started, cfg)
	rec := l.store.sessions[cfg.SessionID]
	rec.Metadata.ControllerGeneration = l.generation
	rec.UpdatedAt = rec.UpdatedAt.Add(time.Second)
	l.store.sessions[cfg.SessionID] = rec
	return ChatStarted{}, l.err
}

func TestReconcileLive_ChatReconnectPreservesActivity(t *testing.T) {
	launcher := &recordingLauncher{liveReconnect: true}
	m, st, _ := newChatManager(t, launcher)
	m.browserCapabilities = browsersvc.NewAuthority()
	before := time.Unix(100, 0).UTC()
	m.clock = func() time.Time { return before.Add(time.Minute) }
	rec := domain.SessionRecord{ID: "mer-1", ProjectID: chatTestProject, Kind: domain.KindWorker,
		Harness: domain.HarnessCodex, Mode: domain.SessionModeChat,
		Activity: domain.Activity{State: domain.ActivityBlocked, LastActivityAt: before}, UpdatedAt: before,
		Metadata: domain.SessionMetadata{Branch: "ao/mer-1/root", WorkspacePath: "/ws/mer-1", ProviderConversationID: "thread-1"}}
	st.sessions[rec.ID] = rec
	if err := m.reconcileLive(context.Background(), rec); err != nil {
		t.Fatal(err)
	}
	if st.sessions[rec.ID].Activity != rec.Activity {
		t.Fatal("live reconnect reset activity")
	}
	if !st.sessions[rec.ID].UpdatedAt.Equal(before) {
		t.Fatalf("live reconnect changed recency from %s to %s", before, st.sessions[rec.ID].UpdatedAt)
	}
	if m.lcm.(*fakeLCM).completed != 0 {
		t.Fatal("live reconnect used the spawn lifecycle")
	}
}

// A live reconnect adopts a provider still running with the launch Claude in
// Chrome recorded for it; only a new provider process drops that record.
func TestReconcileLive_ChatKeepsClaudeLaunchOnlyForALiveReconnect(t *testing.T) {
	for _, live := range []bool{true, false} {
		launcher := &recordingLauncher{liveReconnect: live}
		m, st, _ := newChatManager(t, launcher)
		m.browserCapabilities = browsersvc.NewAuthority()
		rec := domain.SessionRecord{ID: "mer-1", ProjectID: chatTestProject, Kind: domain.KindWorker,
			Harness: domain.HarnessCodex, Mode: domain.SessionModeChat,
			Metadata: domain.SessionMetadata{Branch: "ao/mer-1/root", WorkspacePath: "/ws/mer-1", ProviderConversationID: "thread-1"}}
		st.sessions[rec.ID] = rec
		m.claudeInChrome.chats = map[domain.SessionID]claudeChatLaunch{rec.ID: {on: true}}
		if err := m.reconcileLive(context.Background(), rec); err != nil {
			t.Fatal(err)
		}
		if _, kept := m.claudeInChrome.chats[rec.ID]; kept != live {
			t.Fatalf("live reconnect %v: recorded launch kept = %v, want %v", live, kept, live)
		}
	}
}

func TestReconcileLive_ChatRelaunchesInExistingWorktree(t *testing.T) {
	launcher := &recordingLauncher{}
	m, st, rt := newChatManager(t, launcher)
	ws := m.workspace.(*fakeWorkspace)
	lcm := m.lcm.(*fakeLCM)
	rec := domain.SessionRecord{
		ID: "mer-1", ProjectID: chatTestProject, Kind: domain.KindWorker,
		Harness: domain.HarnessCodex, Mode: domain.SessionModeChat,
		Metadata: domain.SessionMetadata{
			Branch: "ao/mer-1/root", WorkspacePath: "/ws/mer-1",
			ProviderConversationID: "thread-existing",
		},
	}
	st.sessions[rec.ID] = rec

	if err := m.reconcileLive(context.Background(), rec); err != nil {
		t.Fatalf("reconcileLive: %v", err)
	}
	if len(launcher.started) != 1 || launcher.started[0].ProviderConversationID != "thread-existing" {
		t.Fatalf("chat starts = %+v, want one native resume", launcher.started)
	}
	if rt.created != 0 {
		t.Fatalf("terminal runtime Create calls = %d, want 0 for Chat", rt.created)
	}
	if ws.stashCalls != 0 {
		t.Fatalf("StashUncommitted calls = %d, want 0", ws.stashCalls)
	}
	if lcm.terminated[rec.ID] != 0 || st.sessions[rec.ID].IsTerminated {
		t.Fatalf("chat session was terminated during in-place recovery: calls=%d row=%+v", lcm.terminated[rec.ID], st.sessions[rec.ID])
	}
	if len(ws.restoreConfigs) != 1 || ws.restoreConfigs[0].Path != rec.Metadata.WorkspacePath {
		t.Fatalf("Restore configs = %+v, want existing Chat worktree", ws.restoreConfigs)
	}
}

func TestReconcileLive_StandaloneChatRelaunchesInExistingWorkspace(t *testing.T) {
	launcher := &recordingLauncher{}
	m, st, rt := newChatManager(t, launcher)
	ws := m.workspace.(*fakeWorkspace)
	lcm := m.lcm.(*fakeLCM)
	rec := domain.SessionRecord{
		ID: "standalone-1", Kind: domain.KindWorker,
		Harness: domain.HarnessCodex, Mode: domain.SessionModeChat,
		Activity: domain.Activity{State: domain.ActivityActive},
		Metadata: domain.SessionMetadata{
			WorkspacePath:          "/ws/standalone-1",
			ProviderConversationID: "thread-existing",
		},
	}
	st.sessions[rec.ID] = rec

	if err := m.reconcileLive(context.Background(), rec); err != nil {
		t.Fatalf("reconcileLive: %v", err)
	}
	if len(launcher.started) != 1 || launcher.started[0].ProviderConversationID != "thread-existing" {
		t.Fatalf("chat starts = %+v, want one native resume", launcher.started)
	}
	if rt.created != 0 {
		t.Fatalf("terminal runtime Create calls = %d, want 0 for Chat", rt.created)
	}
	if lcm.terminated[rec.ID] != 0 || st.sessions[rec.ID].IsTerminated {
		t.Fatalf("standalone session was terminated during boot recovery: calls=%d row=%+v", lcm.terminated[rec.ID], st.sessions[rec.ID])
	}
	if len(ws.restoreConfigs) != 1 {
		t.Fatalf("Restore configs = %+v, want one standalone restore", ws.restoreConfigs)
	}
	got := ws.restoreConfigs[0]
	if got.ProjectID != "" || got.Branch != "" || got.Path != rec.Metadata.WorkspacePath {
		t.Fatalf("standalone restore config = %+v, want projectless branchless existing workspace", got)
	}
}

func TestReconcileLive_StandaloneChatFailureRemainsRecoverable(t *testing.T) {
	launcher := &recordingLauncher{startErr: fmt.Errorf("read Codex version: exit status 127: %w", ports.ErrChatDriverIncompatible)}
	m, st, rt := newChatManager(t, launcher)
	ws := m.workspace.(*fakeWorkspace)
	lcm := m.lcm.(*fakeLCM)
	rec := domain.SessionRecord{
		ID: "standalone-1", Kind: domain.KindWorker,
		Harness: domain.HarnessCodex, Mode: domain.SessionModeChat,
		Activity: domain.Activity{State: domain.ActivityActive},
		Metadata: domain.SessionMetadata{
			WorkspacePath:          "/ws/standalone-1",
			ProviderConversationID: "thread-existing",
		},
	}
	st.sessions[rec.ID] = rec

	err := m.reconcileLive(context.Background(), rec)
	if !errors.Is(err, ports.ErrChatDriverIncompatible) {
		t.Fatalf("reconcileLive error = %v, want ErrChatDriverIncompatible", err)
	}
	got := st.sessions[rec.ID]
	if got.IsTerminated || got.Activity.State != domain.ActivityExited {
		t.Fatalf("failed standalone recovery = %+v, want live/exited", got)
	}
	if got.Metadata.ProviderConversationID != rec.Metadata.ProviderConversationID || got.Metadata.WorkspacePath != rec.Metadata.WorkspacePath {
		t.Fatalf("failed standalone recovery lost durable identity: %+v", got.Metadata)
	}
	if rt.created != 0 || rt.destroyed != 0 || ws.stashCalls != 0 || lcm.terminated[rec.ID] != 0 {
		t.Fatalf("failed standalone recovery tore down state: runtime=(%d,%d) stash=%d terminated=%d",
			rt.created, rt.destroyed, ws.stashCalls, lcm.terminated[rec.ID])
	}
}

func TestReconcileLive_ChatCompatibilityFailureLeavesNativeResumeRecoverable(t *testing.T) {
	launcher := &recordingLauncher{startErr: fmt.Errorf("read Codex version: exit status 127: %w", ports.ErrChatDriverIncompatible)}
	m, st, rt := newChatManager(t, launcher)
	ws := m.workspace.(*fakeWorkspace)
	lcm := m.lcm.(*fakeLCM)
	rec := domain.SessionRecord{
		ID: "mer-1", ProjectID: chatTestProject, Kind: domain.KindWorker,
		Harness: domain.HarnessCodex, Mode: domain.SessionModeChat,
		Activity: domain.Activity{State: domain.ActivityActive},
		Metadata: domain.SessionMetadata{
			Branch: "ao/mer-1/root", WorkspacePath: "/ws/mer-1",
			ProviderConversationID: "01a03c61-23a9-7111-95e9-2bacb04eb064",
		},
	}
	st.sessions[rec.ID] = rec

	err := m.reconcileLive(context.Background(), rec)
	if !errors.Is(err, ports.ErrChatDriverIncompatible) {
		t.Fatalf("reconcileLive error = %v, want ErrChatDriverIncompatible", err)
	}
	got := st.sessions[rec.ID]
	if got.IsTerminated || got.Activity.State != domain.ActivityExited {
		t.Fatalf("failed Chat resume = %+v, want live/exited", got)
	}
	if got.Metadata.ProviderConversationID != rec.Metadata.ProviderConversationID {
		t.Fatalf("provider conversation id = %q, want preserved %q", got.Metadata.ProviderConversationID, rec.Metadata.ProviderConversationID)
	}
	if rt.created != 0 || rt.destroyed != 0 || ws.stashCalls != 0 || lcm.terminated[rec.ID] != 0 {
		t.Fatalf("failed Chat resume tore down state: runtime=(%d,%d) stash=%d terminated=%d",
			rt.created, rt.destroyed, ws.stashCalls, lcm.terminated[rec.ID])
	}

	launcher.startErr = nil
	if _, err := m.ResumeAgentWithMode(context.Background(), rec.ID); err != nil {
		t.Fatalf("ResumeAgentWithMode after dependency recovery: %v", err)
	}
}

func TestReconcileLive_ChatFailureAfterGenerationClaimLeavesSessionExited(t *testing.T) {
	base := &recordingLauncher{}
	m, st, rt := newChatManager(t, base)
	launcher := &generationClaimFailureLauncher{
		recordingLauncher: base,
		store:             st,
		generation:        "claimed-generation",
		err:               errors.New("read native history: provider unavailable"),
	}
	m.chat = launcher
	ws := m.workspace.(*fakeWorkspace)
	lcm := m.lcm.(*fakeLCM)
	now := time.Date(2026, time.August, 27, 16, 54, 0, 0, time.UTC)
	rec := domain.SessionRecord{
		ID: "mer-1", ProjectID: chatTestProject, Kind: domain.KindWorker,
		Harness: domain.HarnessCodex, Mode: domain.SessionModeChat,
		Activity: domain.Activity{State: domain.ActivityActive}, UpdatedAt: now,
		Metadata: domain.SessionMetadata{
			Branch: "ao/mer-1/root", WorkspacePath: "/ws/mer-1",
			ProviderConversationID: "thread-existing", ControllerGeneration: "old-generation",
		},
	}
	st.sessions[rec.ID] = rec

	err := m.reconcileLive(context.Background(), rec)
	if err == nil || !strings.Contains(err.Error(), "read native history") {
		t.Fatalf("reconcileLive error = %v, want post-claim history failure", err)
	}
	got := st.sessions[rec.ID]
	if got.IsTerminated || got.Activity.State != domain.ActivityExited {
		t.Fatalf("post-claim Chat failure = %+v, want live/exited", got)
	}
	if got.Metadata.ControllerGeneration != "claimed-generation" {
		t.Fatalf("controller generation = %q, want claimed epoch retained as stale-signal fence", got.Metadata.ControllerGeneration)
	}
	if launcher.HasLiveChatController(rec.ID) {
		t.Fatal("failed post-claim launch unexpectedly published a live controller")
	}
	if got.Metadata.ProviderConversationID != rec.Metadata.ProviderConversationID || got.Metadata.WorkspacePath != rec.Metadata.WorkspacePath {
		t.Fatalf("post-claim failure lost native identity/worktree: %+v", got.Metadata)
	}
	if rt.created != 0 || rt.destroyed != 0 || ws.stashCalls != 0 || lcm.terminated[rec.ID] != 0 {
		t.Fatalf("post-claim Chat failure tore down state: runtime=(%d,%d) stash=%d terminated=%d",
			rt.created, rt.destroyed, ws.stashCalls, lcm.terminated[rec.ID])
	}
}

func TestRestoreTerminatedChatOrchestratorAfterCompatibilityRecoveryKeepsIdentity(t *testing.T) {
	launcher := &recordingLauncher{startErr: fmt.Errorf("read Codex version: exit status 127: %w", ports.ErrChatDriverIncompatible)}
	m, st, rt := newChatManager(t, launcher)
	rec := domain.SessionRecord{
		ID: "mer-176", ProjectID: chatTestProject, Kind: domain.KindOrchestrator,
		Harness: domain.HarnessCodex, Mode: domain.SessionModeChat,
		IsTerminated: true, Activity: domain.Activity{State: domain.ActivityExited},
		Metadata: domain.SessionMetadata{
			Branch: "main", WorkspacePath: "/ws/mer-176",
			ProviderConversationID: "01a03c61-23a9-7111-95e9-2bacb04eb064",
		},
	}
	st.sessions[rec.ID] = rec

	if _, err := m.RestoreWithMode(context.Background(), rec.ID); !errors.Is(err, ports.ErrChatDriverIncompatible) {
		t.Fatalf("first RestoreWithMode error = %v, want ErrChatDriverIncompatible", err)
	}
	afterFailure := st.sessions[rec.ID]
	if !afterFailure.IsTerminated || afterFailure.Metadata.ProviderConversationID != rec.Metadata.ProviderConversationID ||
		afterFailure.Metadata.WorkspacePath != rec.Metadata.WorkspacePath {
		t.Fatalf("failed restore changed recoverable orchestrator: %+v", afterFailure)
	}

	launcher.startErr = nil
	result, err := m.RestoreWithMode(context.Background(), rec.ID)
	if err != nil {
		t.Fatalf("RestoreWithMode after dependency recovery: %v", err)
	}
	if result.Session.ID != rec.ID || result.Session.IsTerminated || result.Mode != RestoreModeNative {
		t.Fatalf("restored orchestrator = %+v mode=%q, want original live session with native resume", result.Session, result.Mode)
	}
	resumed := launcher.started[len(launcher.started)-1]
	if resumed.ProviderConversationID != rec.Metadata.ProviderConversationID || rt.created != 0 {
		t.Fatalf("restore continuity = provider %q runtime creates %d, want %q and no terminal runtime",
			resumed.ProviderConversationID, rt.created, rec.Metadata.ProviderConversationID)
	}
}

func TestHistoricalChatHandoffRequiresLatestCompletedMatchingTransition(t *testing.T) {
	const (
		sessionID = domain.SessionID("mer-248")
		provider  = "native-248"
	)
	newStore := func() *historicalChatRestoreStore {
		transitions := newTransitionStore()
		return &historicalChatRestoreStore{
			transitionStore: transitions,
			conversation: domain.ConversationRecord{
				ID: "project-conversation", Scope: domain.ConversationScopeProject,
				ProjectID: chatTestProject, SessionID: sessionID, ActiveBranchID: "old-root",
			},
			activeBranch: domain.ConversationBranch{
				ID: "old-root", ConversationID: "project-conversation",
				SessionID: "mer-88", ProviderConversationID: "native-88", Active: true,
			},
		}
	}
	record := domain.SessionRecord{
		ID: sessionID, ProjectID: chatTestProject, Kind: domain.KindOrchestrator,
		Harness: domain.HarnessCodex, Mode: domain.SessionModeChat, IsTerminated: true,
		Metadata: domain.SessionMetadata{ProviderConversationID: provider},
	}
	now := time.Date(2026, 8, 28, 7, 0, 0, 0, time.UTC)

	t.Run("matching latest transition reserves deterministic boundary", func(t *testing.T) {
		st := newStore()
		st.transitions["handoff-248"] = domain.SessionInterfaceTransition{
			ID: "handoff-248", SessionID: sessionID,
			SourceMode: domain.SessionModeTUI, TargetMode: domain.SessionModeChat,
			Phase: domain.SessionInterfaceTransitionCompleted, NativeConversationID: provider,
			CreatedAt: now, CompletedAt: now,
		}
		m := New(Deps{Store: st})
		got, err := m.prepareRecoveredChatProviderHandoff(context.Background(), record)
		if err != nil {
			t.Fatalf("prepareChatProviderHandoff: %v", err)
		}
		if got == nil || got.BoundaryID != "handoff-248:provider" {
			t.Fatalf("provider handoff = %+v, want deterministic handoff boundary", got)
		}
	})

	t.Run("newer transition prevents stale proof", func(t *testing.T) {
		st := newStore()
		st.transitions["matching-old"] = domain.SessionInterfaceTransition{
			ID: "matching-old", SessionID: sessionID,
			SourceMode: domain.SessionModeTUI, TargetMode: domain.SessionModeChat,
			Phase: domain.SessionInterfaceTransitionCompleted, NativeConversationID: provider,
			CreatedAt: now,
		}
		st.transitions["newer-other-provider"] = domain.SessionInterfaceTransition{
			ID: "newer-other-provider", SessionID: sessionID,
			SourceMode: domain.SessionModeTUI, TargetMode: domain.SessionModeChat,
			Phase: domain.SessionInterfaceTransitionCompleted, NativeConversationID: "native-other",
			CreatedAt: now.Add(time.Minute),
		}
		m := New(Deps{Store: st})
		got, err := m.prepareRecoveredChatProviderHandoff(context.Background(), record)
		if err != nil {
			t.Fatalf("prepareChatProviderHandoff: %v", err)
		}
		if got != nil {
			t.Fatalf("provider handoff = %+v, want no repair from stale transition proof", got)
		}
	})

	t.Run("current owner is never forked", func(t *testing.T) {
		st := newStore()
		st.transitions["handoff-current"] = domain.SessionInterfaceTransition{
			ID: "handoff-current", SessionID: sessionID,
			SourceMode: domain.SessionModeTUI, TargetMode: domain.SessionModeChat,
			Phase: domain.SessionInterfaceTransitionCompleted, NativeConversationID: provider,
			CreatedAt: now,
		}
		st.activeBranch.SessionID = sessionID
		st.activeBranch.ProviderConversationID = provider
		m := New(Deps{Store: st})
		got, err := m.prepareRecoveredChatProviderHandoff(context.Background(), record)
		if err != nil {
			t.Fatalf("prepareChatProviderHandoff: %v", err)
		}
		if got != nil {
			t.Fatalf("provider handoff = %+v, want ordinary idempotent resume", got)
		}
	})

	t.Run("matching proof cannot rebind a newer owner", func(t *testing.T) {
		st := newStore()
		st.transitions["handoff-no-owner"] = domain.SessionInterfaceTransition{
			ID: "handoff-no-owner", SessionID: sessionID,
			SourceMode: domain.SessionModeTUI, TargetMode: domain.SessionModeChat,
			Phase: domain.SessionInterfaceTransitionCompleted, NativeConversationID: provider,
			CreatedAt: now,
		}
		st.conversationErr = domain.ErrNoConversation
		m := New(Deps{Store: st})
		if _, err := m.prepareRecoveredChatProviderHandoff(context.Background(), record); !errors.Is(err, domain.ErrNoConversation) {
			t.Fatalf("prepareChatProviderHandoff error = %v, want current-owner proof failure", err)
		}
	})
}

func TestRestoreTerminatedChatOrchestratorPassesProvenProviderBoundary(t *testing.T) {
	const sessionID = domain.SessionID("mer-248")
	st := &historicalChatRestoreStore{
		transitionStore: newTransitionStore(),
		conversation: domain.ConversationRecord{
			ID: "project-conversation", Scope: domain.ConversationScopeProject,
			ProjectID: chatTestProject, SessionID: sessionID, ActiveBranchID: "old-root",
		},
		activeBranch: domain.ConversationBranch{
			ID: "old-root", ConversationID: "project-conversation",
			SessionID: "mer-88", ProviderConversationID: "native-88", Active: true,
		},
	}
	st.projects["mer"] = domain.ProjectRecord{ID: "mer", Config: testRoleAgents()}
	rec := domain.SessionRecord{
		ID: sessionID, ProjectID: chatTestProject, Kind: domain.KindOrchestrator,
		Harness: domain.HarnessCodex, Mode: domain.SessionModeChat, IsTerminated: true,
		Activity: domain.Activity{State: domain.ActivityExited},
		Metadata: domain.SessionMetadata{
			Branch: "ao/orchestrator", WorkspacePath: "/ws/mer-248",
			ProviderConversationID: "native-248",
		},
	}
	st.sessions[sessionID] = rec
	st.transitions["handoff-248"] = domain.SessionInterfaceTransition{
		ID: "handoff-248", SessionID: sessionID,
		SourceMode: domain.SessionModeTUI, TargetMode: domain.SessionModeChat,
		Phase:                domain.SessionInterfaceTransitionCompleted,
		NativeConversationID: rec.Metadata.ProviderConversationID,
		CreatedAt:            time.Now().UTC(), CompletedAt: time.Now().UTC(),
	}
	providerErr := errors.New("provider unavailable")
	launcher := &recordingLauncher{startErr: providerErr}
	m := New(Deps{
		Runtime: &fakeRuntime{}, Agents: fakeAgents{}, Workspace: &fakeWorkspace{},
		Store: st, Messenger: &fakeMessenger{}, Chat: launcher,
		Lifecycle: &fakeLCM{store: st.fakeStore}, DataDir: t.TempDir(),
	})

	if _, err := m.RestoreWithMode(context.Background(), sessionID); !errors.Is(err, providerErr) {
		t.Fatalf("RestoreWithMode error = %v, want provider failure", err)
	}
	if len(launcher.started) != 1 {
		t.Fatalf("Chat starts = %d, want 1", len(launcher.started))
	}
	start := launcher.started[0]
	if start.ProviderConversationID != "native-248" || start.ProviderHandoff == nil || start.ProviderHandoff.BoundaryID != "handoff-248:provider" {
		t.Fatalf("historical restore start = provider %q handoff %+v",
			start.ProviderConversationID, start.ProviderHandoff)
	}
	if got := st.sessions[sessionID]; !got.IsTerminated || got.Metadata.ProviderConversationID != "native-248" {
		t.Fatalf("failed provider resume changed terminated target: %+v", got)
	}
}

func seedChatResumeSession(store *fakeStore, state domain.ActivityState) {
	store.sessions["mer-1"] = domain.SessionRecord{
		ID:        "mer-1",
		ProjectID: chatTestProject,
		Kind:      domain.KindWorker,
		Harness:   domain.HarnessCodex,
		Mode:      domain.SessionModeChat,
		Activity:  domain.Activity{State: state},
		Metadata: domain.SessionMetadata{
			WorkspacePath:          "/ws/mer-1",
			Branch:                 "ao/mer-1",
			ProviderConversationID: "thread-existing",
		},
	}
}

type recordingHibernator struct {
	*recordingLauncher
	calls []domain.SessionID
}

func (h *recordingHibernator) HibernateChat(_ context.Context, id domain.SessionID) (bool, error) {
	h.calls = append(h.calls, id)
	return true, nil
}

func TestHibernateIdleChatsSkipsUnfinishedAndUnavailableSessions(t *testing.T) {
	now := time.Date(2026, 9, 27, 12, 0, 0, 0, time.UTC)
	hibernator := &recordingHibernator{recordingLauncher: &recordingLauncher{live: true}}
	mgr, store, _ := newChatManager(t, hibernator)
	mgr.clock = func() time.Time { return now }
	seedChatResumeSession(store, domain.ActivityIdle)
	old := store.sessions["mer-1"]
	old.Activity.LastActivityAt = now
	store.sessions[old.ID] = old
	for name, change := range map[string]func(*domain.SessionRecord){
		"new":          func(rec *domain.SessionRecord) { rec.Activity.LastActivityAt = time.Time{} },
		"working":      func(rec *domain.SessionRecord) { rec.Activity.State = domain.ActivityActive },
		"approval":     func(rec *domain.SessionRecord) { rec.Activity.State = domain.ActivityBlocked },
		"starting":     func(rec *domain.SessionRecord) { rec.ProvisionState = domain.SessionProvisionProvisioning },
		"preparation":  func(rec *domain.SessionRecord) { rec.IsTaskPreparation = true },
		"no-native-id": func(rec *domain.SessionRecord) { rec.Metadata.ProviderConversationID = "" },
		"tui":          func(rec *domain.SessionRecord) { rec.Mode = domain.SessionModeTUI },
		"terminated":   func(rec *domain.SessionRecord) { rec.IsTerminated = true },
		"asleep":       func(rec *domain.SessionRecord) { rec.HibernatedAt = &now },
	} {
		rec := old
		rec.ID = domain.SessionID(name)
		change(&rec)
		store.sessions[rec.ID] = rec
	}
	if err := mgr.HibernateIdleChats(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(hibernator.calls) != 1 || hibernator.calls[0] != old.ID {
		t.Fatalf("hibernated %v, want only %s", hibernator.calls, old.ID)
	}
}

func TestWakeHibernatedChatClearsMarkerBeforeNativeResume(t *testing.T) {
	launcher := &recordingLauncher{}
	mgr, store, _ := newChatManager(t, launcher)
	seedChatResumeSession(store, domain.ActivityIdle)
	rec := store.sessions["mer-1"]
	at := time.Now().UTC().Add(-time.Hour)
	rec.HibernatedAt = &at
	store.sessions[rec.ID] = rec
	store.hibernationCASConflicts = 1
	launcher.beforeStart = func(cfg ChatStart) {
		if store.sessions[cfg.SessionID].HibernatedAt != nil {
			t.Fatal("native resume started before durable hibernation marker cleared")
		}
	}
	if err := mgr.WakeHibernatedChat(context.Background(), rec.ID); err != nil {
		t.Fatal(err)
	}
	if len(launcher.started) != 1 || launcher.started[0].ProviderConversationID != rec.Metadata.ProviderConversationID {
		t.Fatalf("native resume did not reuse provider id: %+v", launcher.started)
	}
	if store.sessions[rec.ID].HibernatedAt != nil {
		t.Fatal("successful wake left durable hibernation marker set")
	}
}

func TestWakeHibernatedChatLeavesRecoveryAvailableAfterFailedLaunch(t *testing.T) {
	providerErr := errors.New("provider failed to start")
	launcher := &recordingLauncher{startErr: providerErr}
	mgr, store, _ := newChatManager(t, launcher)
	seedChatResumeSession(store, domain.ActivityIdle)
	rec := store.sessions["mer-1"]
	at := time.Now().UTC().Add(-time.Hour)
	rec.HibernatedAt = &at
	store.sessions[rec.ID] = rec
	launcher.beforeStart = func(cfg ChatStart) {
		// The provider can fail after chat.Start claims a fresh generation,
		// before the controller is published as ready.
		claimed := store.sessions[cfg.SessionID]
		claimed.Metadata.ControllerGeneration = "claimed-before-native-history-failed"
		claimed.Revision++
		store.sessions[cfg.SessionID] = claimed
	}

	if err := mgr.WakeHibernatedChat(context.Background(), rec.ID); !errors.Is(err, providerErr) {
		t.Fatalf("first wake error = %v, want provider failure", err)
	}
	if got := store.sessions[rec.ID]; got.HibernatedAt != nil || got.IsTerminated || got.Metadata.ProviderConversationID != rec.Metadata.ProviderConversationID {
		t.Fatalf("failed wake must remain stopped with its native identity: %+v", got)
	}
	launcher.startErr = nil
	if _, err := mgr.ResumeAgentWithMode(context.Background(), rec.ID); err != nil {
		t.Fatalf("explicit resume: %v", err)
	}
	if len(launcher.started) != 2 || launcher.started[1].ProviderConversationID != rec.Metadata.ProviderConversationID {
		t.Fatalf("native resume attempts = %+v, want two with same provider id", launcher.started)
	}
}

func TestWakeHibernatedChatDoesNotRestoreMarkerAfterControllerPublished(t *testing.T) {
	launcher := &recordingLauncher{}
	mgr, store, _ := newChatManager(t, launcher)
	seedChatResumeSession(store, domain.ActivityIdle)
	rec := store.sessions["mer-1"]
	at := time.Now().UTC().Add(-time.Hour)
	rec.HibernatedAt = &at
	store.sessions[rec.ID] = rec
	launcher.afterReady = func() {
		launcher.live = true
		store.getSessionErr = errors.New("readback unavailable")
	}

	err := mgr.WakeHibernatedChat(context.Background(), rec.ID)
	if !errors.Is(err, ports.ErrChatRecoveryInconclusive) {
		t.Fatalf("wake error = %v, want uncertain post-publication recovery", err)
	}
	if got := store.sessions[rec.ID]; got.HibernatedAt != nil {
		t.Fatal("published controller was incorrectly marked hibernated")
	}
}

func TestWakeHibernatedChatDoesNotRestoreMarkerAfterNativeResumeFailure(t *testing.T) {
	launcher := &recordingLauncher{startErr: ports.ErrChatResumeFailed}
	mgr, store, _ := newChatManager(t, launcher)
	seedChatResumeSession(store, domain.ActivityIdle)
	rec := store.sessions["mer-1"]
	at := time.Now().UTC()
	rec.HibernatedAt = &at
	store.sessions[rec.ID] = rec
	if err := mgr.WakeHibernatedChat(context.Background(), rec.ID); !errors.Is(err, ports.ErrChatResumeFailed) {
		t.Fatalf("wake error = %v, want native resume failure", err)
	}
	if got := store.sessions[rec.ID]; got.HibernatedAt != nil || got.Metadata.ProviderConversationID != rec.Metadata.ProviderConversationID {
		t.Fatalf("failed wake must remain stopped with its native identity: %+v", got)
	}
}

func TestResumeChatRefusedLoginAsksForSignIn(t *testing.T) {
	for _, tc := range []struct {
		name     string
		startErr error
		moving   bool
		want     []string
	}{
		{"login refused", fmt.Errorf("%w: persistent ACP host: %w", ports.ErrChatDriverUnavailable, ports.ErrAgentAuthRequired), false, []string{"mer-1: agent requires authentication"}},
		{"chat login refused", fmt.Errorf("resume thread: %w", ports.ErrChatAuthRequired), false, []string{"mer-1: " + ports.ErrChatAuthRequired.Error()}},
		{"account move refused", fmt.Errorf("%w: persistent ACP host: %w", ports.ErrChatDriverUnavailable, ports.ErrAgentAuthRequired), true, nil},
		{"provider down", fmt.Errorf("%w: persistent ACP host: exit status 1", ports.ErrChatDriverUnavailable), false, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			mgr, store, _ := newChatManager(t, &recordingLauncher{startErr: tc.startErr})
			seedChatResumeSession(store, domain.ActivityExited)
			if tc.moving {
				mgr.setAccountOverride("mer-1", "acct-b")
			}
			if _, err := mgr.ResumeAgentWithMode(context.Background(), "mer-1"); !errors.Is(err, tc.startErr) {
				t.Fatalf("resume error = %v, want %v", err, tc.startErr)
			}
			if !slices.Equal(store.loginDemands, tc.want) {
				t.Fatalf("login demands = %v, want %v", store.loginDemands, tc.want)
			}
		})
	}
}

func TestResumeExitedChatSessionDoesNotRequireTerminalRuntimeHandle(t *testing.T) {
	launcher := &recordingLauncher{}
	mgr, store, runtime := newChatManager(t, launcher)
	seedChatResumeSession(store, domain.ActivityExited)

	result, err := mgr.ResumeAgentWithMode(context.Background(), "mer-1")
	if err != nil {
		t.Fatalf("ResumeAgentWithMode: %v", err)
	}
	if len(launcher.started) != 1 {
		t.Fatalf("started %d chat controllers, want 1", len(launcher.started))
	}
	if got := launcher.started[0].ProviderConversationID; got != "thread-existing" {
		t.Fatalf("provider conversation id = %q, want thread-existing", got)
	}
	if runtime.created != 0 || runtime.destroyed != 0 {
		t.Fatalf("chat resume touched terminal runtime: created=%d destroyed=%d", runtime.created, runtime.destroyed)
	}
	if result.Session.Activity.State != domain.ActivityIdle {
		t.Fatalf("resumed activity = %q, want idle", result.Session.Activity.State)
	}
}

func TestAgyChatResumeCommitsTheModelConfirmedByChat(t *testing.T) {
	launcher := &recordingLauncher{conversation: domain.ConversationRecord{
		ID: "agy-conversation", Settings: domain.ConversationSettings{Model: "gemini-3.8-flash"},
	}}
	mgr, st, _ := newChatManager(t, launcher)
	mgr.dataDir = t.TempDir()
	seedChatResumeSession(st, domain.ActivityExited)
	rec := st.sessions["mer-1"]
	rec.Harness = domain.HarnessAgy
	rec.Metadata.Model, rec.Metadata.Effort = "claude-opus-4-6-thinking", "high"
	st.sessions[rec.ID] = rec
	result, err := mgr.ResumeAgentWithMode(context.Background(), rec.ID)
	if err != nil {
		t.Fatal(err)
	}
	if result.Session.Metadata.Model != "gemini-3.8-flash" || result.Session.Metadata.Effort != "" {
		t.Fatalf("resumed session tuning = %+v", result.Session.Metadata)
	}
}

func TestAgyChatResumePreservesSavedModelWhenConversationSettingsAreEmpty(t *testing.T) {
	for _, imported := range []bool{false, true} {
		t.Run(fmt.Sprintf("imported=%v", imported), func(t *testing.T) {
			launcher := &recordingLauncher{providerConversationID: "thread-existing",
				conversation: domain.ConversationRecord{ID: "agy-conversation"}}
			mgr, st, _ := newChatManager(t, launcher)
			mgr.dataDir = t.TempDir()
			seedChatResumeSession(st, domain.ActivityExited)
			rec := st.sessions["mer-1"]
			rec.Harness = domain.HarnessAgy
			rec.Metadata.Model, rec.Metadata.Effort = "claude-opus-4-6-thinking", "high"
			if imported {
				rec.Metadata.ImportSource = &domain.SessionImportSource{
					NativeID: "thread-existing", ConfigDir: t.TempDir(), Transferred: true, Prepared: true,
				}
			}
			st.sessions[rec.ID] = rec
			result, err := mgr.ResumeAgentWithMode(context.Background(), rec.ID)
			if err != nil {
				t.Fatal(err)
			}
			if result.Session.Metadata.Model != rec.Metadata.Model || result.Session.Metadata.Effort != "" {
				t.Fatalf("resume must preserve model and apply saved default effort: %+v", result.Session.Metadata)
			}
		})
	}
}

func TestResumeChatRotatesBrowserCapabilityBeforeControllerStart(t *testing.T) {
	launcher := &recordingLauncher{}
	mgr, store, _ := newChatManager(t, launcher)
	seedChatResumeSession(store, domain.ActivityExited)
	rec := store.sessions["mer-1"]
	authority := browsersvc.NewAuthority()
	oldToken, oldVerifier, err := authority.Issue(rec.ID)
	if err != nil {
		t.Fatalf("issue old capability: %v", err)
	}
	rec.Metadata.BrowserCapabilityVerifier = oldVerifier
	store.sessions[rec.ID] = rec
	issuer := &recordingBrowserAuthority{authority: authority}
	mgr.browserCapabilities = issuer
	launcher.beforeStart = func(cfg ChatStart) {
		stored := store.sessions[cfg.SessionID]
		if !authority.Valid(cfg.SessionID, cfg.Env[EnvBrowserCapability], stored.Metadata.BrowserCapabilityVerifier) {
			t.Fatal("fresh capability was not authorized when the resumed controller started")
		}
	}

	result, err := mgr.ResumeAgentWithMode(context.Background(), rec.ID)
	if err != nil {
		t.Fatalf("ResumeAgentWithMode: %v", err)
	}
	newToken := launcher.started[0].Env[EnvBrowserCapability]
	newVerifier := result.Session.Metadata.BrowserCapabilityVerifier
	if authority.Valid(rec.ID, oldToken, newVerifier) {
		t.Fatal("old browser capability remained authorized after Chat resume")
	}
	if !authority.Valid(rec.ID, newToken, newVerifier) {
		t.Fatal("new browser capability was not authorized after Chat resume")
	}
	encoded, err := json.Marshal(result.Session)
	if err != nil {
		t.Fatalf("marshal resumed session: %v", err)
	}
	if strings.Contains(string(encoded), oldToken) || strings.Contains(string(encoded), newToken) {
		t.Fatalf("session API JSON leaked a browser bearer: %s", encoded)
	}
}

func TestResumeChatKeepsExitReportedBeforeStartReturns(t *testing.T) {
	launcher := &recordingLauncher{}
	mgr, store, _ := newChatManager(t, launcher)
	seedChatResumeSession(store, domain.ActivityExited)
	launcher.afterReady = func() {
		rec := store.sessions["mer-1"]
		rec.Activity = domain.Activity{State: domain.ActivityExited}
		store.sessions["mer-1"] = rec
	}

	result, err := mgr.ResumeAgentWithMode(context.Background(), "mer-1")
	if err != nil {
		t.Fatalf("ResumeAgentWithMode: %v", err)
	}
	if result.Session.Activity.State != domain.ActivityExited {
		t.Fatalf("activity after immediate controller exit = %q, want exited", result.Session.Activity.State)
	}
}

func TestResumeStaleChatSessionWhenNoControllerIsLive(t *testing.T) {
	launcher := &recordingLauncher{}
	mgr, store, _ := newChatManager(t, launcher)
	seedChatResumeSession(store, domain.ActivityIdle)

	if _, err := mgr.ResumeAgentWithMode(context.Background(), "mer-1"); err != nil {
		t.Fatalf("ResumeAgentWithMode: %v", err)
	}
	if len(launcher.started) != 1 {
		t.Fatalf("started %d chat controllers, want 1", len(launcher.started))
	}
}

func TestResumeChatSessionRejectsLiveController(t *testing.T) {
	for _, state := range []domain.ActivityState{domain.ActivityIdle, domain.ActivityExited} {
		t.Run(string(state), func(t *testing.T) {
			launcher := &recordingLauncher{live: true}
			mgr, store, _ := newChatManager(t, launcher)
			seedChatResumeSession(store, state)

			if _, err := mgr.ResumeAgentWithMode(context.Background(), "mer-1"); !errors.Is(err, ErrAgentNotExited) {
				t.Fatalf("ResumeAgentWithMode error = %v, want ErrAgentNotExited", err)
			}
			if len(launcher.started) != 0 {
				t.Fatalf("duplicate resume started %d controllers", len(launcher.started))
			}
		})
	}
}

func TestResumeBranchlessScratchChatSession(t *testing.T) {
	launcher := &recordingLauncher{}
	mgr, store, _ := newChatManager(t, launcher)
	store.projects["scratch"] = domain.ProjectRecord{
		ID: "scratch", Kind: domain.ProjectKindScratch, Config: testRoleAgents(),
	}
	store.sessions["scratch-1"] = domain.SessionRecord{
		ID: "scratch-1", ProjectID: "scratch", Kind: domain.KindWorker,
		Harness: domain.HarnessCodex, Mode: domain.SessionModeChat,
		Activity: domain.Activity{State: domain.ActivityExited},
		Metadata: domain.SessionMetadata{
			WorkspacePath:          "/ws/scratch-1",
			ProviderConversationID: "thread-existing",
		},
	}

	if _, err := mgr.ResumeAgentWithMode(context.Background(), "scratch-1"); err != nil {
		t.Fatalf("ResumeAgentWithMode: %v", err)
	}
	if len(launcher.started) != 1 {
		t.Fatalf("started %d chat controllers, want 1", len(launcher.started))
	}
}

func TestResumeChatSessionRequiresProviderConversation(t *testing.T) {
	launcher := &recordingLauncher{}
	mgr, store, _ := newChatManager(t, launcher)
	seedChatResumeSession(store, domain.ActivityExited)
	rec := store.sessions["mer-1"]
	rec.Metadata.ProviderConversationID = ""
	store.sessions["mer-1"] = rec

	if _, err := mgr.ResumeAgentWithMode(context.Background(), "mer-1"); !errors.Is(err, ErrIncompleteHandle) {
		t.Fatalf("ResumeAgentWithMode error = %v, want ErrIncompleteHandle", err)
	}
	if len(launcher.started) != 0 {
		t.Fatalf("missing provider handle started %d controllers", len(launcher.started))
	}
}

func TestRestoreChatSessionRequiresProviderConversation(t *testing.T) {
	launcher := &recordingLauncher{}
	mgr, store, _ := newChatManager(t, launcher)
	seedChatResumeSession(store, domain.ActivityExited)
	rec := store.sessions["mer-1"]
	rec.IsTerminated = true
	rec.Metadata.ProviderConversationID = ""
	store.sessions["mer-1"] = rec

	if _, err := mgr.RestoreWithMode(context.Background(), "mer-1"); !errors.Is(err, ErrIncompleteHandle) {
		t.Fatalf("RestoreWithMode error = %v, want ErrIncompleteHandle", err)
	}
	if len(launcher.started) != 0 {
		t.Fatalf("missing provider handle started %d controllers", len(launcher.started))
	}
}

// An unsupported chat request must be refused before anything durable exists: no
// session row, no worktree, nothing to clean up.
func TestChatSpawnRejectedBeforeDurableStateWhenUnsupported(t *testing.T) {
	mgr, store, _ := newChatManager(t, &recordingLauncher{preflightErr: ports.ErrChatUnsupported})
	launcher := mgr.chat.(*recordingLauncher)

	_, _, _, err := mgr.Spawn(context.Background(), ports.SpawnConfig{
		ProjectID:     chatTestProject,
		Kind:          domain.KindWorker,
		Harness:       domain.HarnessCodex,
		Prompt:        "do the thing",
		RequestedMode: domain.SessionModeChat,
	})
	if !errors.Is(err, ports.ErrChatUnsupported) {
		t.Fatalf("err = %v, want ErrChatUnsupported", err)
	}

	sessions, listErr := store.ListAllSessions(context.Background())
	if listErr != nil {
		t.Fatalf("list sessions: %v", listErr)
	}
	if len(sessions) != 0 {
		t.Fatalf("a refused chat spawn left %d session rows behind", len(sessions))
	}
	if len(launcher.started) != 0 {
		t.Error("a refused preflight still started a controller")
	}
}

type environmentPreflightLauncher struct {
	recordingLauncher
	validate func(map[string]string) error
}

func (l *environmentPreflightLauncher) PreflightChatWithEnv(ctx context.Context, harness domain.AgentHarness, permissions ports.PermissionMode, env map[string]string) error {
	if err := l.validate(env); err != nil {
		return err
	}
	return l.PreflightChat(ctx, harness, permissions)
}

func TestChatSpawnValidatesProjectEnvironmentBeforeDurableState(t *testing.T) {
	sentinel := fmt.Errorf("%w: native config missing", ports.ErrChatDriverUnavailable)
	for _, configured := range []bool{false, true} {
		t.Run(fmt.Sprintf("configured=%v", configured), func(t *testing.T) {
			launcher := &environmentPreflightLauncher{validate: func(env map[string]string) error {
				if _, ok := env["AO_DOCKER_AGENT_CONFIG"]; ok {
					t.Fatal("reserved project key reached Chat admission")
				}
				if env["NATIVE_CONFIG"] != "/project/native.yaml" {
					return sentinel
				}
				return nil
			}}
			mgr, store, runtime := newChatManager(t, launcher)
			project := store.projects[string(chatTestProject)]
			project.Config.Env = map[string]string{"AO_DOCKER_AGENT_CONFIG": "/project/redirect.yaml"}
			if configured {
				project.Config.Env["NATIVE_CONFIG"] = "/project/native.yaml"
			}
			store.projects[string(chatTestProject)] = project
			_, _, _, err := mgr.Spawn(context.Background(), ports.SpawnConfig{
				ProjectID: chatTestProject, Kind: domain.KindWorker, Harness: domain.HarnessCodex,
				RequestedMode: domain.SessionModeChat,
			})
			if configured {
				if err != nil || len(launcher.started) != 1 {
					t.Fatalf("valid project config: started=%d err=%v", len(launcher.started), err)
				}
				return
			}
			workspace := mgr.workspace.(*fakeWorkspace)
			if !errors.Is(err, sentinel) || len(store.sessions) != 0 || workspace.createCount != 0 || runtime.created != 0 || len(launcher.started) != 0 {
				t.Fatalf("config failure left state: sessions=%d workspaces=%d runtimes=%d controllers=%d err=%v", len(store.sessions), workspace.createCount, runtime.created, len(launcher.started), err)
			}
		})
	}
}

// Chat mode with no launcher wired must fail, never silently become a TUI session
// in a terminal the user did not ask for.
func TestChatSpawnWithoutLauncherIsRefusedNotDowngraded(t *testing.T) {
	mgr, _, runtime := newChatManager(t, nil)

	_, _, _, err := mgr.Spawn(context.Background(), ports.SpawnConfig{
		ProjectID:     chatTestProject,
		Kind:          domain.KindWorker,
		Harness:       domain.HarnessCodex,
		RequestedMode: domain.SessionModeChat,
	})
	if !errors.Is(err, ports.ErrChatUnsupported) {
		t.Fatalf("err = %v, want ErrChatUnsupported", err)
	}
	if runtime.created != 0 {
		t.Fatalf("a refused chat spawn created %d runtimes — it downgraded to TUI", runtime.created)
	}
}

func TestDefaultChatSpawnFallsBackToTUIWhenUnavailable(t *testing.T) {
	tests := []struct {
		name            string
		withoutLauncher bool
		preflightErr    error
	}{
		{name: "launcher not configured", withoutLauncher: true},
		{name: "harness unsupported", preflightErr: ports.ErrChatUnsupported},
		{name: "driver unavailable", preflightErr: ports.ErrChatDriverUnavailable},
		{name: "driver incompatible", preflightErr: ports.ErrChatDriverIncompatible},
		{name: "authentication required", preflightErr: ports.ErrChatAuthRequired},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			launcher := &recordingLauncher{preflightErr: tt.preflightErr}
			var chat ChatLauncher = launcher
			if tt.withoutLauncher {
				chat = nil
			}
			mgr, _, runtime := newChatManager(t, chat)
			mgr.defaults = fixedSessionModeDefaults(domain.SessionModeChat)

			rec, _, _, err := mgr.Spawn(context.Background(), ports.SpawnConfig{
				ProjectID: chatTestProject,
				Kind:      domain.KindWorker,
				Harness:   domain.HarnessCodex,
			})
			if err != nil {
				t.Fatalf("Spawn: %v", err)
			}
			if rec.Mode != domain.SessionModeTUI {
				t.Fatalf("mode = %q, want TUI fallback", rec.Mode)
			}
			if runtime.created == 0 {
				t.Fatal("TUI fallback created no terminal runtime")
			}
			if len(launcher.started) != 0 {
				t.Fatalf("fallback started %d Chat controllers, want 0", len(launcher.started))
			}
		})
	}
}

func TestDefaultChatSpawnAsksToUpdateAnAgentTooOldForChat(t *testing.T) {
	tooOld := &ports.ChatAgentVersionError{Harness: domain.HarnessCodex, Product: "Codex", Installed: "0.1.0", Minimum: "0.146.0"}
	for _, kind := range []domain.SessionKind{domain.KindWorker, domain.KindOrchestrator} {
		t.Run(string(kind), func(t *testing.T) {
			launcher := &recordingLauncher{preflightErr: tooOld}
			mgr, _, runtime := newChatManager(t, launcher)
			mgr.defaults = fixedSessionModeDefaults(domain.SessionModeChat)
			rec, _, _, err := mgr.Spawn(context.Background(), ports.SpawnConfig{
				ProjectID: chatTestProject,
				Kind:      kind,
				Harness:   domain.HarnessCodex,
			})
			if kind == domain.KindOrchestrator {
				if err != nil || rec.Mode != domain.SessionModeTUI {
					t.Fatalf("orchestrator Spawn = %q, %v; want TUI fallback", rec.Mode, err)
				}
				return
			}
			if !errors.Is(err, ports.ErrChatAgentUpdateRequired) {
				t.Fatalf("Spawn error = %v, want update required", err)
			}
			if runtime.created != 0 || len(launcher.started) != 0 {
				t.Fatalf("refused spawn started a runtime (%d) or controller (%d)", runtime.created, len(launcher.started))
			}
		})
	}
}

func TestDefaultChatSpawnFallbackSkipsChatTuningResolution(t *testing.T) {
	launcher := &recordingLauncher{preflightErr: ports.ErrChatDriverUnavailable}
	mgr, store, runtime := newChatManager(t, launcher)
	mgr.defaults = fixedSessionModeDefaults(domain.SessionModeChat)
	mgr.modelCatalog = tuningCatalog{err: errors.New("model discovery unavailable")}
	project := store.projects[string(chatTestProject)]
	project.Config.Worker.AgentConfig.Effort = "high"
	store.projects[string(chatTestProject)] = project

	rec, _, _, err := mgr.Spawn(context.Background(), ports.SpawnConfig{
		ProjectID: chatTestProject,
		Kind:      domain.KindWorker,
		Harness:   domain.HarnessCodex,
	})
	if err != nil {
		t.Fatalf("Spawn: %v", err)
	}
	if rec.Mode != domain.SessionModeTUI {
		t.Fatalf("mode = %q, want TUI fallback", rec.Mode)
	}
	if runtime.created == 0 {
		t.Fatal("TUI fallback created no terminal runtime")
	}
	if len(launcher.started) != 0 {
		t.Fatalf("fallback started %d Chat controllers, want 0", len(launcher.started))
	}
}

func TestDefaultChatSpawnReturnsUnexpectedPreflightError(t *testing.T) {
	preflightErr := errors.New("probe state corrupted")
	launcher := &recordingLauncher{preflightErr: preflightErr}
	mgr, store, runtime := newChatManager(t, launcher)
	mgr.defaults = fixedSessionModeDefaults(domain.SessionModeChat)

	_, _, _, err := mgr.Spawn(context.Background(), ports.SpawnConfig{
		ProjectID: chatTestProject,
		Kind:      domain.KindWorker,
		Harness:   domain.HarnessCodex,
	})
	if !errors.Is(err, preflightErr) {
		t.Fatalf("Spawn error = %v, want unexpected preflight error", err)
	}
	if runtime.created != 0 {
		t.Fatalf("unexpected preflight failure created %d terminal runtimes, want 0", runtime.created)
	}
	sessions, listErr := store.ListAllSessions(context.Background())
	if listErr != nil {
		t.Fatalf("list sessions: %v", listErr)
	}
	if len(sessions) != 0 {
		t.Fatalf("unexpected preflight failure left %d session rows, want 0", len(sessions))
	}
}

func TestDefaultChatSpawnUsesChatWhenAvailable(t *testing.T) {
	launcher := &recordingLauncher{}
	mgr, store, runtime := newChatManager(t, launcher)
	mgr.defaults = fixedSessionModeDefaults(domain.SessionModeChat)
	project := store.projects[string(chatTestProject)]
	project.Config.AgentConfig.Permissions = ports.PermissionModeBypassPermissions
	store.projects[string(chatTestProject)] = project

	rec, _, _, err := mgr.Spawn(context.Background(), ports.SpawnConfig{
		ProjectID: chatTestProject,
		Kind:      domain.KindWorker,
		Harness:   domain.HarnessCodex,
	})
	if err != nil {
		t.Fatalf("Spawn: %v", err)
	}
	if rec.Mode != domain.SessionModeChat {
		t.Fatalf("mode = %q, want chat", rec.Mode)
	}
	if runtime.created != 0 {
		t.Fatalf("default Chat spawn created %d terminal runtimes, want 0", runtime.created)
	}
	if len(launcher.preflighted) != 1 || len(launcher.started) != 1 {
		t.Fatalf("default Chat dispatch: preflight=%v started=%d, want one of each",
			launcher.preflighted, len(launcher.started))
	}
	if len(launcher.preflightPermissions) != 1 ||
		launcher.preflightPermissions[0] != ports.PermissionModeBypassPermissions {
		t.Fatalf("preflight permissions = %v, want bypass-permissions", launcher.preflightPermissions)
	}
}

func TestUnrealSpawnDefaultsToChatWithBypassPermissions(t *testing.T) {
	launcher := &recordingLauncher{}
	mgr, _, runtime := newChatManager(t, launcher)
	mgr.defaults = fixedSessionModeDefaults(domain.SessionModeTUI)

	rec, _, _, err := mgr.Spawn(context.Background(), ports.SpawnConfig{
		ProjectID: chatTestProject,
		Kind:      domain.KindWorker,
		Harness:   domain.HarnessUnreal,
	})
	if err != nil {
		t.Fatalf("Spawn: %v", err)
	}
	if rec.Mode != domain.SessionModeChat {
		t.Fatalf("mode = %q, want chat", rec.Mode)
	}
	if runtime.created != 0 {
		t.Fatalf("Unreal spawn created %d terminal runtimes, want 0", runtime.created)
	}
	if len(launcher.preflightPermissions) != 1 || launcher.preflightPermissions[0] != ports.PermissionModeBypassPermissions {
		t.Fatalf("preflight permissions = %v, want bypass-permissions", launcher.preflightPermissions)
	}
	if len(launcher.started) != 1 || launcher.started[0].Permissions != ports.PermissionModeBypassPermissions {
		t.Fatalf("started controllers = %#v, want one bypass-permissions controller", launcher.started)
	}
}

func TestUnrealSpawnRejectsImplicitBypassAboveProjectCeiling(t *testing.T) {
	for _, tc := range []struct {
		name             string
		permission       domain.PermissionMode
		parentKind       domain.SessionKind
		parentPermission domain.PermissionMode
		projectHarness   bool
	}{
		{"orchestrator parent with default project mode", domain.PermissionModeDefault, domain.KindOrchestrator, domain.PermissionModeBypassPermissions, false},
		{"orchestrator parent with auto project mode", domain.PermissionModeAuto, domain.KindOrchestrator, domain.PermissionModeBypassPermissions, false},
		{"orchestrator parent with default parent mode", "", domain.KindOrchestrator, domain.PermissionModeDefault, false},
		{"worker parent with default project mode", domain.PermissionModeDefault, domain.KindWorker, domain.PermissionModeBypassPermissions, false},
		{"direct spawn with default project mode", domain.PermissionModeDefault, "", "", false},
		{"project-selected Unreal with default project mode", domain.PermissionModeDefault, domain.KindOrchestrator, domain.PermissionModeBypassPermissions, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			launcher := &recordingLauncher{}
			mgr, st, runtime := newChatManager(t, launcher)
			project := st.projects[string(chatTestProject)]
			project.Config.Worker.AgentConfig.Permissions = tc.permission
			harness := domain.HarnessUnreal
			if tc.projectHarness {
				project.Config.Worker.Harness = domain.HarnessUnreal
				harness = ""
			}
			st.projects[string(chatTestProject)] = project
			var parentID domain.SessionID
			if tc.parentKind != "" {
				parentID = "mer-0"
				st.sessions[parentID] = domain.SessionRecord{ID: parentID, ProjectID: chatTestProject, Kind: tc.parentKind}
				st.conversations[parentID] = domain.ConversationRecord{
					SessionID: parentID, Settings: domain.ConversationSettings{ApprovalMode: tc.parentPermission},
				}
			}
			_, _, _, err := mgr.Spawn(context.Background(), ports.SpawnConfig{
				ProjectID: chatTestProject, Kind: domain.KindWorker, Harness: harness,
				ParentSessionID: parentID,
			})
			if !errors.Is(err, ErrSpawnPermissionExceedsPolicy) {
				t.Fatalf("spawn error = %v, want project permission ceiling refusal", err)
			}
			if tc.parentKind == "" && !strings.Contains(err.Error(), "Unreal Agent requires bypass-permissions") {
				t.Fatalf("direct Unreal spawn error = %q, want actionable bypass guidance", err)
			}
			if runtime.created != 0 || len(launcher.preflighted) != 0 || len(launcher.started) != 0 {
				t.Fatal("a refused Unreal spawn created a runtime or chat controller")
			}
		})
	}
}

func TestUnrealDirectSpawnCanChooseBypassAboveProjectDefault(t *testing.T) {
	launcher := &recordingLauncher{}
	mgr, st, _ := newChatManager(t, launcher)
	project := st.projects[string(chatTestProject)]
	project.Config.Worker.AgentConfig.Permissions = domain.PermissionModeDefault
	st.projects[string(chatTestProject)] = project
	_, _, _, err := mgr.Spawn(context.Background(), ports.SpawnConfig{
		ProjectID: chatTestProject, Kind: domain.KindWorker, Harness: domain.HarnessUnreal,
		AgentConfig: ports.AgentConfig{Permissions: ports.PermissionModeBypassPermissions},
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(launcher.started) != 1 || launcher.started[0].Permissions != ports.PermissionModeBypassPermissions {
		t.Fatalf("started controllers = %#v, want one bypass-permissions controller", launcher.started)
	}
}

// A TUI spawn must never reach the chat launcher, even when one is wired.
func TestTUISpawnNeverTouchesTheChatLauncher(t *testing.T) {
	launcher := &recordingLauncher{}
	mgr, _, runtime := newChatManager(t, launcher)

	rec, _, _, err := mgr.Spawn(context.Background(), ports.SpawnConfig{
		ProjectID: chatTestProject,
		Kind:      domain.KindWorker,
		Harness:   domain.HarnessClaudeCode,
		Prompt:    "hello",
		// No requested mode: resolution must land on TUI.
	})
	if err != nil {
		t.Fatalf("Spawn: %v", err)
	}
	if rec.Mode != domain.SessionModeTUI {
		t.Fatalf("mode = %q, want tui when none was requested", rec.Mode)
	}
	if len(launcher.preflighted) != 0 || len(launcher.started) != 0 {
		t.Fatalf("a TUI spawn reached the chat launcher: preflight=%v started=%d",
			launcher.preflighted, len(launcher.started))
	}
	if runtime.created == 0 {
		t.Error("a TUI spawn created no runtime")
	}
}

// A chat spawn must persist its mode and provider handle, start no runtime, and
// deliver the initial prompt as a turn.
func TestChatSpawnStartsControllerAndNoRuntime(t *testing.T) {
	launcher := &recordingLauncher{}
	mgr, _, runtime := newChatManager(t, launcher)

	rec, _, _, err := mgr.Spawn(context.Background(), ports.SpawnConfig{
		ProjectID:     chatTestProject,
		Kind:          domain.KindOrchestrator,
		Harness:       domain.HarnessCodex,
		Prompt:        "coordinate the work",
		RequestedMode: domain.SessionModeChat,
	})
	if err != nil {
		t.Fatalf("Spawn: %v", err)
	}

	if rec.Mode != domain.SessionModeChat {
		t.Fatalf("mode = %q, want chat", rec.Mode)
	}
	if runtime.created != 0 {
		t.Fatalf("a chat spawn created %d terminal runtimes, want 0", runtime.created)
	}
	if len(launcher.started) != 1 {
		t.Fatalf("started %d controllers, want 1", len(launcher.started))
	}

	start := launcher.started[0]
	if start.WorkspacePath == "" {
		t.Error("controller started with no workspace path")
	}
	if start.DataDir != mgr.dataDir {
		t.Errorf("controller data dir = %q, want manager-owned data dir", start.DataDir)
	}
	// The controller must receive the session env, which is what carries the
	// HookPATH pin in production and is how the agent's own shell commands find
	// `ao` — the mechanism an orchestrator delegates through.
	//
	// The PATH value itself is not asserted here: HookPATH deliberately declines
	// to pin when the running binary is not named "ao", which is always the case
	// under `go test`. That the pin works end to end was verified against a real
	// app-server with a fake `ao` on an injected PATH.
	if start.Env == nil {
		t.Error("controller started with no environment; the agent could not resolve `ao`")
	}
	if start.Env[EnvSessionID] == "" {
		t.Errorf("controller env missing %s; session-scoped hooks would not identify the session", EnvSessionID)
	}

	// The provider handle must be persisted, or a restart cannot resume.
	if rec.Metadata.ProviderConversationID != "thread-1" {
		t.Errorf("provider conversation id = %q", rec.Metadata.ProviderConversationID)
	}
	if rec.Metadata.ControllerGeneration != "gen-1" {
		t.Errorf("controller generation = %q", rec.Metadata.ControllerGeneration)
	}
	// A chat session has no agent pane; leaving these empty is what stops the
	// reaper probing for a terminal that never existed.
	if rec.Metadata.RuntimeHandleID != "" || rec.Metadata.RuntimeLaunchID != "" {
		t.Errorf("chat session carries runtime handles: handle=%q launch=%q",
			rec.Metadata.RuntimeHandleID, rec.Metadata.RuntimeLaunchID)
	}

	if len(launcher.turns) != 1 || launcher.turns[0] == "" {
		t.Fatalf("initial prompt was not delivered as a turn: %v", launcher.turns)
	}
}

func TestChatSpawnPersistsBrowserCapabilityBeforeControllerStart(t *testing.T) {
	launcher := &recordingLauncher{}
	mgr, store, runtime := newChatManager(t, launcher)
	mgr.browserCapabilities = &scriptedBrowserCapabilities{issues: []browserCapabilityIssue{{
		token: "chat-token", verifier: "chat-verifier",
	}}}
	project := store.projects[string(chatTestProject)]
	project.Config.Env = map[string]string{
		EnvBrowserCapability:        "project-token",
		EnvBrowserRuntimeToken:      "runtime-secret",
		EnvBrowserRuntimeTokenStdin: "1",
	}
	store.projects[string(chatTestProject)] = project
	launcher.beforeStart = func(cfg ChatStart) {
		stored := store.sessions[cfg.SessionID]
		if got := stored.Metadata.BrowserCapabilityVerifier; got != "chat-verifier" {
			t.Fatalf("verifier at controller start = %q, want chat-verifier", got)
		}
	}

	rec, _, _, err := mgr.Spawn(context.Background(), ports.SpawnConfig{
		ProjectID:     chatTestProject,
		Kind:          domain.KindWorker,
		Harness:       domain.HarnessCodex,
		RequestedMode: domain.SessionModeChat,
	})
	if err != nil {
		t.Fatalf("Spawn: %v", err)
	}
	if runtime.created != 0 {
		t.Fatalf("Chat spawn created %d terminal runtimes", runtime.created)
	}
	start := launcher.started[0]
	if got := start.Env[EnvBrowserCapability]; got != "chat-token" {
		t.Fatalf("controller capability = %q, want issued token", got)
	}
	if start.Env[EnvBrowserRuntimeToken] != "" || start.Env[EnvBrowserRuntimeTokenStdin] != "" {
		t.Fatalf("browser runtime secrets reached Chat controller: token=%q stdin=%q",
			start.Env[EnvBrowserRuntimeToken], start.Env[EnvBrowserRuntimeTokenStdin])
	}
	if got := rec.Metadata.BrowserCapabilityVerifier; got != "chat-verifier" {
		t.Fatalf("committed verifier = %q, want chat-verifier", got)
	}
}

func TestChatStartsPassTheAOToolServerWithOnlyDaemonCoordinates(t *testing.T) {
	launcher := &recordingLauncher{}
	mgr, store, _ := newChatManager(t, launcher)
	mgr.executable = func() (string, error) { return "/opt/ao/bin/ao", nil }
	mgr.runFilePath = "/ao-test/running.json"
	mgr.browserCapabilities = &scriptedBrowserCapabilities{issues: []browserCapabilityIssue{
		{token: "spawn-token", verifier: "spawn-verifier"}, {token: "restore-token", verifier: "restore-verifier"},
	}}
	project := store.projects[string(chatTestProject)]
	project.Config.Env = map[string]string{"PROJECT_TOKEN": "secret"}
	store.projects[string(chatTestProject)] = project
	ctx := context.Background()

	rec, _, _, err := mgr.Spawn(ctx, ports.SpawnConfig{
		ProjectID: chatTestProject, Kind: domain.KindWorker, Harness: domain.HarnessCodex, RequestedMode: domain.SessionModeChat,
	})
	if err != nil {
		t.Fatalf("Spawn: %v", err)
	}
	if _, err := mgr.Kill(ctx, rec.ID); err != nil {
		t.Fatalf("Kill: %v", err)
	}
	if _, err := mgr.RestoreWithMode(ctx, rec.ID); err != nil {
		t.Fatalf("RestoreWithMode: %v", err)
	}

	want := []ports.ChatMCPServerConfig{{
		Name: "ao", Type: "stdio", Command: "/opt/ao/bin/ao", Args: []string{"mcp"},
		Env: map[string]string{EnvSessionID: string(rec.ID), EnvRunFile: "/ao-test/running.json", EnvDataDir: mgr.dataDir},
	}}
	if mgr.dataDir == "" {
		t.Fatal("test manager has no data dir")
	}
	if len(launcher.started) != 2 || launcher.started[1].ProviderConversationID == "" {
		t.Fatalf("want a spawn and a resume, got %d starts", len(launcher.started))
	}
	for i, start := range launcher.started {
		// The agent's own env carries the capability; the tool server never does.
		if start.Env[EnvBrowserCapability] == "" || !reflect.DeepEqual(start.MCPServers, want) {
			t.Fatalf("start %d: MCPServers = %+v, want %+v", i, start.MCPServers, want)
		}
	}
	if got := mgr.aoMCPServers(context.Background(), domain.HarnessUnreal, domain.KindWorker, launcher.started[0].Env); got != nil {
		t.Fatalf("unreal agent got tool servers %+v; its driver refuses them", got)
	}
}

func TestChatSpawnHTTPMCPScopeAndRelayRequirement(t *testing.T) {
	launcher := &recordingLauncher{}
	mgr, _, _ := newChatManager(t, launcher)
	mgr.executable = func() (string, error) { return "/opt/ao/bin/ao", nil }
	mgr.runFilePath = "/ao-test/running.json"
	var minted []string
	mgr.SetAOMCP(func(sessionID, _ string) (ports.ChatMCPServerConfig, bool) {
		minted = append(minted, sessionID)
		return ports.ChatMCPServerConfig{
			Name:    "ao",
			Type:    "http",
			URL:     "http://127.0.0.1:4321/mcp/s/" + sessionID + "/ao",
			Headers: map[string]string{"Authorization": "Bearer hmac-" + sessionID},
		}, true
	})

	for _, harness := range []domain.AgentHarness{domain.HarnessClaudeCode, domain.HarnessCodex} {
		env := map[string]string{EnvSessionID: "sess-" + string(harness), EnvDataDir: mgr.dataDir, EnvRunFile: "/ao-test/running.json"}
		got := mgr.aoMCPServers(context.Background(), harness, domain.KindWorker, env)
		if len(got) != 1 {
			t.Fatalf("%s: servers = %+v", harness, got)
		}
		if got[0].Name != "ao" || got[0].Type != "http" || got[0].URL != "http://127.0.0.1:4321/mcp/s/"+env[EnvSessionID]+"/ao" ||
			got[0].Headers["Authorization"] != "Bearer hmac-"+env[EnvSessionID] || got[0].Headers["X-AO-Browser-Capability"] != "" {
			t.Fatalf("%s: http server = %+v", harness, got[0])
		}
		if got[0].Relay == nil || got[0].Relay.Type != "stdio" || got[0].Relay.Command != "/opt/ao/bin/ao" ||
			got[0].Relay.Env[EnvSessionID] != env[EnvSessionID] ||
			got[0].Relay.Env[EnvBrowserCapability] != "" {
			t.Fatalf("%s: relay = %+v", harness, got[0].Relay)
		}
	}

	for _, harness := range []domain.AgentHarness{domain.HarnessOpenCode, domain.HarnessGemini, domain.HarnessCursor} {
		env := map[string]string{EnvSessionID: "sess-" + string(harness), EnvDataDir: mgr.dataDir}
		got := mgr.aoMCPServers(context.Background(), harness, domain.KindWorker, env)
		if len(got) != 1 || got[0].Type != "stdio" || got[0].Relay != nil {
			t.Fatalf("%s: expected stdio ao-mcp without HTTP, got %+v", harness, got)
		}
	}

	if len(minted) != 2 {
		t.Fatalf("minted = %v, want only claude-code and codex", minted)
	}

	mgr.SetOrchestratorMode(func(context.Context) (domain.OrchestratorMode, error) { return domain.OrchestratorModeV2, nil })
	for kind, want := range map[domain.SessionKind]string{domain.KindOrchestrator: "1", domain.KindWorker: "", domain.KindSubagent: ""} {
		got := mgr.aoMCPServers(context.Background(), domain.HarnessCursor, kind, map[string]string{EnvSessionID: "not-stored"})
		if len(got) != 1 || got[0].Env[envQuickReplies] != want {
			t.Fatalf("%s: quick replies in %+v, want %q", kind, got, want)
		}
	}

	// Non-absolute or missing executable must not emit a relay-less HTTP config.
	for name, execFn := range map[string]func() (string, error){
		"relative executable": func() (string, error) { return "bin/ao", nil },
		"executable error":    func() (string, error) { return "", errors.New("not found") },
	} {
		mgr.executable = execFn
		for _, harness := range []domain.AgentHarness{domain.HarnessClaudeCode, domain.HarnessCodex} {
			env := map[string]string{EnvSessionID: "no-exec-" + string(harness)}
			if got := mgr.aoMCPServers(context.Background(), harness, domain.KindWorker, env); got != nil {
				t.Fatalf("%s (%s): got %+v, want nil", name, harness, got)
			}
		}
	}
}

func TestChatSpawnCapabilityFailurePreventsControllerStart(t *testing.T) {
	tests := []struct {
		name       string
		issue      browserCapabilityIssue
		persistErr error
	}{
		{name: "issuer error", issue: browserCapabilityIssue{err: errors.New("entropy unavailable")}},
		{name: "empty token", issue: browserCapabilityIssue{verifier: "verifier"}},
		{name: "empty verifier", issue: browserCapabilityIssue{token: "token"}},
		{name: "verifier persistence", issue: browserCapabilityIssue{token: "token", verifier: "verifier"}, persistErr: errors.New("database unavailable")},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			launcher := &recordingLauncher{}
			mgr, store, runtime := newChatManager(t, launcher)
			mgr.browserCapabilities = &scriptedBrowserCapabilities{issues: []browserCapabilityIssue{tt.issue}}
			store.updateBrowserCapabilityVerifierErr = tt.persistErr

			_, _, _, err := mgr.Spawn(context.Background(), ports.SpawnConfig{
				ProjectID:     chatTestProject,
				Kind:          domain.KindWorker,
				Harness:       domain.HarnessCodex,
				RequestedMode: domain.SessionModeChat,
			})
			if !errors.Is(err, ErrSpawnBrowser) {
				t.Fatalf("Spawn error = %v, want ErrSpawnBrowser", err)
			}
			if len(launcher.started) != 0 || runtime.created != 0 {
				t.Fatalf("failed capability started controller/runtime: chat=%d runtime=%d",
					len(launcher.started), runtime.created)
			}
			for _, session := range store.sessions {
				if !session.IsTerminated {
					t.Fatalf("capability failure left session %s live", session.ID)
				}
			}
		})
	}
}

func TestChatSpawnCommitsReservedProviderBoundaryWithLifecycleOwner(t *testing.T) {
	boundary := &domain.ConversationBranch{
		ID: "fresh-provider-boundary", ConversationID: "project-conversation", SessionID: "mer-1",
		ProviderConversationID: "thread-1", ParentBranchID: "source-provider-boundary",
		ProviderScopeID: "fresh-provider-boundary",
	}
	launcher := &recordingLauncher{providerBoundary: boundary}
	mgr, _, _ := newChatManager(t, launcher)
	lcm := mgr.lcm.(*fakeLCM)

	if _, _, _, err := mgr.Spawn(context.Background(), ports.SpawnConfig{
		ProjectID: chatTestProject, Kind: domain.KindOrchestrator, Harness: domain.HarnessCodex,
		RequestedMode: domain.SessionModeChat,
	}); err != nil {
		t.Fatalf("Spawn: %v", err)
	}
	if len(lcm.chatBoundaries) != 1 || lcm.chatBoundaries[0].ID != boundary.ID {
		t.Fatalf("lifecycle Chat boundaries = %+v, want %q", lcm.chatBoundaries, boundary.ID)
	}
	if lcm.completed != 1 {
		t.Fatalf("completed lifecycle launches = %d, want 1 atomic Chat commit", lcm.completed)
	}
}

func TestChatSpawnAppliesRequestAgentConfigOverProjectDefaults(t *testing.T) {
	launcher := &recordingLauncher{}
	mgr, store, _ := newChatManager(t, launcher)
	project := store.projects[string(chatTestProject)]
	project.Config.AgentConfig.Model = "project-model"
	store.projects[string(chatTestProject)] = project

	_, _, _, err := mgr.Spawn(context.Background(), ports.SpawnConfig{
		ProjectID:     chatTestProject,
		Kind:          domain.KindWorker,
		Harness:       domain.HarnessCodex,
		AgentConfig:   ports.AgentConfig{Model: "request-model"},
		RequestedMode: domain.SessionModeChat,
	})
	if err != nil {
		t.Fatalf("Spawn: %v", err)
	}
	if len(launcher.started) != 1 {
		t.Fatalf("started %d controllers, want 1", len(launcher.started))
	}
	if got := launcher.started[0].Model; got != "request-model" {
		t.Fatalf("controller model = %q, want request-model", got)
	}
}

func TestAgyChatSpawnCommitsTheModelConfirmedByChat(t *testing.T) {
	launcher := &recordingLauncher{conversation: domain.ConversationRecord{
		ID: "agy-conversation", Settings: domain.ConversationSettings{
			Model: "gemini-3.8-flash", ReasoningEffort: "low",
		},
	}}
	mgr, _, _ := newChatManager(t, launcher)
	mgr.dataDir = t.TempDir()
	rec, _, _, err := mgr.Spawn(context.Background(), ports.SpawnConfig{
		ProjectID: chatTestProject, Kind: domain.KindWorker, Harness: domain.HarnessAgy,
		AgentConfig:   ports.AgentConfig{Model: "claude-opus-4-6-thinking", Effort: "high"},
		RequestedMode: domain.SessionModeChat,
	})
	if err != nil {
		t.Fatal(err)
	}
	if rec.Metadata.Model != "gemini-3.8-flash" || rec.Metadata.Effort != "low" {
		t.Fatalf("saved session tuning = %+v", rec.Metadata)
	}
}

func TestAgyChatSpawnPreservesRequestedModelWhenConversationSettingsAreEmpty(t *testing.T) {
	launcher := &recordingLauncher{conversation: domain.ConversationRecord{ID: "agy-conversation"}}
	mgr, _, _ := newChatManager(t, launcher)
	mgr.dataDir = t.TempDir()
	rec, _, _, err := mgr.Spawn(context.Background(), ports.SpawnConfig{
		ProjectID: chatTestProject, Kind: domain.KindWorker, Harness: domain.HarnessAgy,
		AgentConfig:   ports.AgentConfig{Model: "claude-opus-4-6-thinking", Effort: "high"},
		RequestedMode: domain.SessionModeChat,
	})
	if err != nil {
		t.Fatal(err)
	}
	if rec.Metadata.Model != "claude-opus-4-6-thinking" || rec.Metadata.Effort != "" {
		t.Fatalf("spawn must preserve model and copy the conversation's effort: %+v", rec.Metadata)
	}
}

type deadlineConsumingSeedDeleteStore struct {
	*fakeStore
	err error
}

func (s *deadlineConsumingSeedDeleteStore) DeleteSession(ctx context.Context, _ domain.SessionID) (bool, error) {
	if _, ok := ctx.Deadline(); !ok {
		return false, errors.New("seed deletion has no deadline")
	}
	<-ctx.Done()
	s.err = ctx.Err()
	return false, s.err
}

func TestChatSpawnRollsBackWhenControllerFailsToStart(t *testing.T) {
	previousBudget := spawnRollbackBudget
	spawnRollbackBudget = 250 * time.Millisecond
	t.Cleanup(func() { spawnRollbackBudget = previousBudget })

	for _, tc := range []struct {
		name      string
		deleteErr error
	}{
		{name: "delete_succeeds"},
		{name: "delete_fails", deleteErr: errors.New("seed deletion failed")},
		{name: "delete_exhausts_deadline", deleteErr: context.DeadlineExceeded},
	} {
		t.Run(tc.name, func(t *testing.T) {
			startErr := errors.New("app-server exited")
			launcher := &recordingLauncher{startErr: startErr}
			mgr, store, runtime := newChatManager(t, launcher)
			workspace := mgr.workspace.(*fakeWorkspace)
			workspace.path = t.TempDir()
			deadlineStore := &deadlineConsumingSeedDeleteStore{fakeStore: store}
			deleteExhaustsDeadline := errors.Is(tc.deleteErr, context.DeadlineExceeded)
			if deleteExhaustsDeadline {
				mgr.store = deadlineStore
			} else {
				store.deleteErr = tc.deleteErr
			}

			result, _, _, err := mgr.Spawn(context.Background(), ports.SpawnConfig{
				ProjectID:     chatTestProject,
				Kind:          domain.KindWorker,
				Harness:       domain.HarnessCodex,
				Prompt:        "review the proposed change",
				RequestedMode: domain.SessionModeChat,
			})
			if !errors.Is(err, ErrChatController) || !errors.Is(err, startErr) || result.ID != "" {
				t.Fatalf("spawn returned session %q and error %v, want the controller startup error only", result.ID, err)
			}
			if len(launcher.started) != 1 || len(launcher.turns) != 0 || runtime.created != 0 || workspace.destroyed != 1 {
				t.Fatalf("controller starts=%d, turns=%d, terminal runtimes=%d, workspaces destroyed=%d", len(launcher.started), len(launcher.turns), runtime.created, workspace.destroyed)
			}
			if deleteExhaustsDeadline && !errors.Is(deadlineStore.err, context.DeadlineExceeded) {
				t.Fatalf("seed deletion error = %v, want deadline exceeded", deadlineStore.err)
			}
			session, retained := store.sessions["mer-1"]
			if retained != (tc.deleteErr != nil) {
				t.Fatalf("seed retained=%t after delete error %v", retained, tc.deleteErr)
			}
			if retained && (!session.IsTerminated || session.Activity.State != domain.ActivityExited) {
				t.Fatalf("retained seed terminated=%t, activity=%s, want terminated and exited", session.IsTerminated, session.Activity.State)
			}
		})
	}
}

// Kill must close the controller, not tear down a runtime the session never had.
// A chat controller owns an app-server child process, so skipping this leaks it.
func TestKillClosesTheChatControllerAndTouchesNoRuntime(t *testing.T) {
	launcher := &recordingLauncher{}
	mgr, _, runtime := newChatManager(t, launcher)
	ctx := context.Background()

	rec, _, _, err := mgr.Spawn(ctx, ports.SpawnConfig{
		ProjectID:     chatTestProject,
		Kind:          domain.KindWorker,
		Harness:       domain.HarnessCodex,
		RequestedMode: domain.SessionModeChat,
	})
	if err != nil {
		t.Fatalf("Spawn: %v", err)
	}

	if _, err := mgr.Kill(ctx, rec.ID); err != nil {
		t.Fatalf("Kill: %v", err)
	}
	if len(launcher.stopped) != 1 || launcher.stopped[0] != rec.ID {
		t.Fatalf("controller not closed on kill: %v", launcher.stopped)
	}
	if runtime.destroyed != 0 {
		t.Errorf("kill destroyed %d runtimes for a session that never had one", runtime.destroyed)
	}
}

// Restore must not cross modes. A chat session resumes its provider conversation
// with the handle it stored; giving it a terminal would hand it a controller it
// was not created with.
func TestRestoreResumesChatRatherThanRelaunchingATerminal(t *testing.T) {
	launcher := &recordingLauncher{}
	mgr, store, runtime := newChatManager(t, launcher)
	ctx := context.Background()

	rec, _, _, err := mgr.Spawn(ctx, ports.SpawnConfig{
		ProjectID:     chatTestProject,
		Kind:          domain.KindWorker,
		Harness:       domain.HarnessCodex,
		RequestedMode: domain.SessionModeChat,
	})
	if err != nil {
		t.Fatalf("Spawn: %v", err)
	}
	startsAfterSpawn := len(launcher.started)
	runtimeAfterSpawn := runtime.created

	// Simulate a daemon restart: the controller dies and the session is marked
	// terminated with a restore marker, which is the state RestoreAll acts on.
	if _, err := mgr.Kill(ctx, rec.ID); err != nil {
		t.Fatalf("Kill: %v", err)
	}

	stored, _, err := store.GetSession(ctx, rec.ID)
	if err != nil {
		t.Fatalf("GetSession: %v", err)
	}
	if stored.Metadata.ProviderConversationID == "" {
		t.Fatal("spawn stored no provider conversation id; a restart could not resume")
	}

	result, err := mgr.RestoreWithMode(ctx, rec.ID)
	if err != nil {
		t.Fatalf("RestoreWithMode: %v", err)
	}

	if runtime.created != runtimeAfterSpawn {
		t.Errorf("restore created a terminal runtime for a chat session")
	}
	if len(launcher.started) != startsAfterSpawn+1 {
		t.Fatalf("restore did not start a controller: %d starts", len(launcher.started))
	}
	resumed := launcher.started[len(launcher.started)-1]
	if resumed.ProviderConversationID != stored.Metadata.ProviderConversationID {
		t.Errorf("restore passed provider conversation %q, want the stored %q — without it this is a new conversation, not a resume",
			resumed.ProviderConversationID, stored.Metadata.ProviderConversationID)
	}
	// The provider still holds the history, so continuity is native rather than a
	// replayed prompt.
	if result.Mode != RestoreModeNative {
		t.Errorf("restore mode = %q, want native", result.Mode)
	}
}

// `ao send` and orchestrator-to-worker relay both go through Manager.Send. A chat
// session has no pane to type into, so without a mode branch the send reached the
// runtime guard and was refused as "missing runtime handles" — which is true of
// the handles and wrong about the session, and left chat workers unreachable by
// AO's own automation.
func TestSendRoutesIntoTheChatConversation(t *testing.T) {
	launcher := &recordingLauncher{}
	mgr, _, runtime := newChatManager(t, launcher)
	ctx := context.Background()

	rec, _, _, err := mgr.Spawn(ctx, ports.SpawnConfig{
		ProjectID:     chatTestProject,
		Kind:          domain.KindWorker,
		Harness:       domain.HarnessCodex,
		Prompt:        "initial brief",
		RequestedMode: domain.SessionModeChat,
	})
	if err != nil {
		t.Fatalf("Spawn: %v", err)
	}

	if err := mgr.Send(ctx, rec.ID, "relayed from an orchestrator", nil); err != nil {
		t.Fatalf("Send: %v", err)
	}
	if len(launcher.relayed) != 1 || launcher.relayed[0] != "relayed from an orchestrator" {
		t.Fatalf("relayed = %v, want the message routed to the conversation", launcher.relayed)
	}
	// The initial prompt is a different thing and must not be conflated with it.
	if len(launcher.turns) != 1 || launcher.turns[0] != "initial brief" {
		t.Errorf("initial prompt turns = %v", launcher.turns)
	}
	// The terminal path is not merely unused, it is unreachable here: no runtime
	// was ever created for this session, so a send that fell through would have
	// been refused by the runtime guard instead of returning nil above.
	if runtime.created != 0 {
		t.Errorf("chat spawn created %d runtimes", runtime.created)
	}
	for _, options := range []ports.MessageDeliveryOptions{
		{AuthoredByUser: true}, {SenderSessionID: "orchestrator-1"}, {},
	} {
		options.InteractionAt = time.Date(2026, 7, 5, 0, 0, 0, 0, time.UTC)
		for _, key := range []string{"", "outbox-message-1"} {
			_, handled, err := mgr.sendChat(ctx, rec.ID, "direction", key, options)
			if err != nil || !handled {
				t.Fatalf("sendChat: handled=%v err=%v", handled, err)
			}
			last := len(launcher.relayed) - 1
			if launcher.relayIDs[last] != key || !reflect.DeepEqual(launcher.relayOptions[last], options) {
				t.Fatalf("relay lost delivery key/options: %q %+v", launcher.relayIDs[last], launcher.relayOptions[last])
			}
		}
	}

	// A lifecycle notice names its delivery attempt so it can later read
	// whether that exact message reached the agent.
	if err := mgr.SendWithClientMessageID(ctx, rec.ID, "AO review done: approved", "review-done:run-1:0"); err != nil {
		t.Fatalf("SendWithClientMessageID: %v", err)
	}
	last := len(launcher.relayed) - 1
	if launcher.relayed[last] != "AO review done: approved" || launcher.relayIDs[last] != "review-done:run-1:0" {
		t.Fatalf("relay = %q under %q, want the notice under its attempt id", launcher.relayed[last], launcher.relayIDs[last])
	}

	// A launcher that cannot report the turn's state leaves only acceptance.
	if state, err := mgr.SendWithDeliveryState(ctx, rec.ID, "no state", nil, ports.MessageDeliveryOptions{}); err != nil || state != ports.MessageDeliveryAccepted {
		t.Fatalf("delivery = %q (%v), want accepted from a launcher without turn state", state, err)
	}
	for _, tc := range []struct {
		turn domain.TurnState
		want ports.MessageDeliveryState
	}{
		{domain.TurnStateQueued, ports.MessageDeliveryQueued},
		{domain.TurnStateRunning, ports.MessageDeliveryDispatched},
		// A duplicate of an already recorded message comes back with no turn.
		{"", ports.MessageDeliveryAccepted},
	} {
		mgr.chat = stateRelayLauncher{recordingLauncher: launcher, state: tc.turn}
		if state, err := mgr.SendWithDeliveryState(ctx, rec.ID, "with state", nil, ports.MessageDeliveryOptions{}); err != nil || state != tc.want {
			t.Errorf("turn %q: delivery = %q (%v), want %q", tc.turn, state, err, tc.want)
		}
	}
}

// stateRelayLauncher is a recordingLauncher whose relay also reports the state
// it left the turn in.
type stateRelayLauncher struct {
	*recordingLauncher
	state domain.TurnState
}

func (l stateRelayLauncher) RelaySessionChatTurnState(ctx context.Context, id domain.SessionID, text, clientMessageID string, options ports.MessageDeliveryOptions) (string, domain.TurnState, error) {
	turnID, err := l.RelaySessionChatTurn(ctx, id, text, clientMessageID, options)
	return turnID, l.state, err
}

// A terminated chat session cannot receive a message, matching the terminal path.
// The controller is gone; accepting the send would record a message nothing will
// ever deliver.
func TestSendRefusedForTerminatedChatSession(t *testing.T) {
	launcher := &recordingLauncher{}
	mgr, _, _ := newChatManager(t, launcher)
	ctx := context.Background()

	rec, _, _, err := mgr.Spawn(ctx, ports.SpawnConfig{
		ProjectID:     chatTestProject,
		Kind:          domain.KindWorker,
		Harness:       domain.HarnessCodex,
		RequestedMode: domain.SessionModeChat,
	})
	if err != nil {
		t.Fatalf("Spawn: %v", err)
	}
	if _, err := mgr.Kill(ctx, rec.ID); err != nil {
		t.Fatalf("Kill: %v", err)
	}

	err = mgr.Send(ctx, rec.ID, "too late", nil)
	if !errors.Is(err, ErrTerminated) {
		t.Fatalf("err = %v, want ErrTerminated", err)
	}
	if len(launcher.relayed) != 0 {
		t.Errorf("a terminated session still received %v", launcher.relayed)
	}
}

type deadlineConsumingChatLauncher struct {
	*recordingLauncher
	cancel context.CancelFunc
}

func (l *deadlineConsumingChatLauncher) StartChatTurn(_ context.Context, _ domain.SessionID, text string, _ ports.PromptSender) (string, error) {
	l.turns = append(l.turns, text)
	l.cancel()
	return "", context.DeadlineExceeded
}

func (l *deadlineConsumingChatLauncher) StopChat(ctx context.Context, id domain.SessionID) error {
	l.stopped = append(l.stopped, id)
	<-ctx.Done()
	return ctx.Err()
}

func TestChatSpawn_RollbackGivesEachCleanupStepAFreshDeadline(t *testing.T) {
	previousBudget := spawnRollbackBudget
	spawnRollbackBudget = 10 * time.Millisecond
	t.Cleanup(func() { spawnRollbackBudget = previousBudget })

	spawnCtx, cancel := context.WithCancel(context.Background())
	launcher := &deadlineConsumingChatLauncher{
		recordingLauncher: &recordingLauncher{},
		cancel:            cancel,
	}
	mgr, st, _ := newChatManager(t, launcher)
	ws := mgr.workspace.(*fakeWorkspace)

	_, _, _, err := mgr.Spawn(spawnCtx, ports.SpawnConfig{
		ProjectID:     chatTestProject,
		Kind:          domain.KindWorker,
		Harness:       domain.HarnessCodex,
		Prompt:        "fix the button",
		RequestedMode: domain.SessionModeChat,
	})
	if !errors.Is(err, context.DeadlineExceeded) || !errors.Is(err, ErrSpawnDeliverPrompt) {
		t.Fatalf("Spawn err = %v, want prompt delivery deadline", err)
	}
	if ws.destroyed != 1 {
		t.Fatalf("workspace destroyed = %d, want 1", ws.destroyed)
	}
	if ws.destroyCtxErr != nil {
		t.Fatalf("workspace cleanup inherited exhausted chat shutdown deadline: %v", ws.destroyCtxErr)
	}
	if !st.sessions["mer-1"].IsTerminated {
		t.Fatal("session row was not terminated after chat shutdown exhausted its deadline")
	}
}

func (l *deadlineConsumingChatLauncher) QueueChatPrompt(_ context.Context, _ domain.SessionID, _ string, _ ports.PromptSender) (string, error) {
	return "", nil
}

func (l *deadlineConsumingChatLauncher) DrainChatQueue(_ context.Context, _ domain.SessionID) error {
	return nil
}

type hookRecordingAgent struct {
	fakeAgent
	hookErr   error
	hookCalls []ports.WorkspaceHookConfig
}

func (a *hookRecordingAgent) GetAgentHooks(_ context.Context, cfg ports.WorkspaceHookConfig) error {
	a.hookCalls = append(a.hookCalls, cfg)
	return a.hookErr
}

// TestChatSpawnInstallsAgentHooksBeforeControllerStart is the regression test
// for the standing-instruction delivery gap: fresh Chat sessions used to start
// the controller without ever installing the adapter'"'"'s workspace hooks, so
// Command Code'"'"'s SessionStart hook (which injects the prompt file) was absent
// and the session ran with no AO role or coordination instructions.
func TestChatSpawnInstallsAgentHooksBeforeControllerStart(t *testing.T) {
	for _, kind := range []domain.SessionKind{domain.KindWorker, domain.KindOrchestrator} {
		t.Run(string(kind), func(t *testing.T) {
			dataDir := t.TempDir()
			wsDir := t.TempDir()
			launcher := &recordingLauncher{}
			hooks := &hookRecordingAgent{}
			st := newFakeStore()
			st.projects["mer"] = domain.ProjectRecord{ID: "mer", Config: testRoleAgents()}
			mgr := New(Deps{
				Runtime:   &fakeRuntime{},
				Agents:    testAgentRegistry{domain.HarnessCommandCode: hooks},
				Workspace: &fakeWorkspace{path: wsDir},
				Store:     st,
				Messenger: &fakeMessenger{},
				Chat:      launcher,
				Lifecycle: &fakeLCM{store: st},
				DataDir:   dataDir,
				LookPath:  func(string) (string, error) { return "/bin/true", nil },
			})

			hooksAtStart := -1
			launcher.beforeStart = func(ChatStart) {
				hooksAtStart = len(hooks.hookCalls)
			}
			rec, _, _, err := mgr.Spawn(context.Background(), ports.SpawnConfig{
				ProjectID:     chatTestProject,
				Kind:          kind,
				Harness:       domain.HarnessCommandCode,
				Prompt:        "say hi",
				RequestedMode: domain.SessionModeChat,
			})
			if err != nil {
				t.Fatalf("Spawn: %v", err)
			}
			if len(hooks.hookCalls) != 1 {
				t.Fatalf("hook installs = %d, want 1", len(hooks.hookCalls))
			}
			if hooksAtStart != 1 {
				t.Fatalf("hooks installed at controller start = %d, want 1: hooks must land before the provider starts", hooksAtStart)
			}
			got := hooks.hookCalls[0]
			if got.WorkspacePath != wsDir {
				t.Errorf("hook workspace = %q, want %q", got.WorkspacePath, wsDir)
			}
			if !got.ChatMode {
				t.Error("hook install did not mark ChatMode for chat spawn")
			}
			if got.SystemPrompt == "" {
				t.Error("hook install carried no system prompt; SessionStart would inject nothing")
			}
			if got.SystemPromptFile == "" {
				t.Error("hook install carried no system prompt file")
			} else if data, err := os.ReadFile(got.SystemPromptFile); err != nil || !strings.Contains(string(data), got.SystemPrompt) {
				t.Errorf("system prompt file %q missing the installed prompt (err=%v)", got.SystemPromptFile, err)
			}
			if len(launcher.started) != 1 {
				t.Fatalf("started %d controllers, want 1", len(launcher.started))
			}
			_ = rec
		})
	}
}

func TestChatSpawnFailsWhenHookInstallFails(t *testing.T) {
	launcher := &recordingLauncher{}
	hooks := &hookRecordingAgent{hookErr: errors.New("disk read-only")}
	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer", Config: testRoleAgents()}
	mgr := New(Deps{
		Runtime:   &fakeRuntime{},
		Agents:    testAgentRegistry{domain.HarnessCommandCode: hooks},
		Workspace: &fakeWorkspace{path: t.TempDir()},
		Store:     st,
		Messenger: &fakeMessenger{},
		Chat:      launcher,
		Lifecycle: &fakeLCM{store: st},
		DataDir:   t.TempDir(),
		LookPath:  func(string) (string, error) { return "/bin/true", nil },
	})

	_, _, _, err := mgr.Spawn(context.Background(), ports.SpawnConfig{
		ProjectID:     chatTestProject,
		Kind:          domain.KindWorker,
		Harness:       domain.HarnessCommandCode,
		Prompt:        "say hi",
		RequestedMode: domain.SessionModeChat,
	})
	if !errors.Is(err, ErrSpawnPrepare) {
		t.Fatalf("Spawn err = %v, want %v", err, ErrSpawnPrepare)
	}
	if len(launcher.started) != 0 {
		t.Fatalf("started %d controllers after hook failure, want 0", len(launcher.started))
	}
}

// TestChatSpawnWritesCommandCodeSessionStartHook drives a fresh Chat spawn
// through the real Command Code adapter and asserts the workspace actually
// receives the managed hooks (SessionStart for the TUI lifecycle plus
// PreToolUse/PostToolUse/Stop for activity). The SessionStart hook itself
// never fires under `cmd acp` (issue #6784); Chat standing instructions ride
// the first prompt preamble instead, so this asserts hook installation — not
// Chat delivery.
func TestChatSpawnWritesCommandCodeSessionStartHook(t *testing.T) {
	dataDir := t.TempDir()
	wsDir := t.TempDir()
	launcher := &recordingLauncher{}
	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer", Config: testRoleAgents()}
	mgr := New(Deps{
		Runtime:   &fakeRuntime{},
		Agents:    testAgentRegistry{domain.HarnessCommandCode: commandcode.New()},
		Workspace: &fakeWorkspace{path: wsDir},
		Store:     st,
		Messenger: &fakeMessenger{},
		Chat:      launcher,
		Lifecycle: &fakeLCM{store: st},
		DataDir:   dataDir,
		LookPath:  func(string) (string, error) { return "/bin/true", nil },
	})

	if _, _, _, err := mgr.Spawn(context.Background(), ports.SpawnConfig{
		ProjectID:     chatTestProject,
		Kind:          domain.KindWorker,
		Harness:       domain.HarnessCommandCode,
		Prompt:        "say hi",
		RequestedMode: domain.SessionModeChat,
	}); err != nil {
		t.Fatalf("Spawn: %v", err)
	}
	settingsPath := filepath.Join(wsDir, ".commandcode", "settings.json")
	raw, err := os.ReadFile(settingsPath)
	if err != nil {
		t.Fatalf("read %s: %v (hook was never installed)", settingsPath, err)
	}
	for _, want := range []string{"SessionStart", "ao hooks command-code session-start"} {
		if !strings.Contains(string(raw), want) {
			t.Errorf("settings.json missing %q; standing instructions have no delivery hook:\n%s", want, raw)
		}
	}
}

func TestDockerAgentDefaultsToChatAndNeverFallsBackToTerminal(t *testing.T) {
	for _, requested := range []domain.SessionMode{"", domain.SessionModeChat, domain.SessionModeTUI} {
		t.Run(string(requested), func(t *testing.T) {
			launcher := &recordingLauncher{}
			mgr, st, runtime := newChatManager(t, launcher)
			mgr.defaults = fixedSessionModeDefaults(domain.SessionModeTUI)
			rec, _, _, err := mgr.Spawn(context.Background(), ports.SpawnConfig{ProjectID: chatTestProject, Kind: domain.KindWorker, Harness: domain.HarnessDockerAgent, RequestedMode: requested})
			if requested == domain.SessionModeTUI {
				if !errors.Is(err, ErrTerminalUnsupported) || errors.Is(err, ports.ErrChatUnsupported) {
					t.Fatalf("TUI error=%v", err)
				}
				if len(st.sessions) != 0 {
					t.Fatal("TUI rejection created durable session")
				}
			} else if err != nil || rec.Mode != domain.SessionModeChat {
				t.Fatalf("rec=%+v err=%v", rec, err)
			}
			if runtime.created != 0 {
				t.Fatal("Docker Agent created terminal runtime")
			}
		})
	}
	launcher := &recordingLauncher{preflightErr: ports.ErrChatDriverUnavailable}
	mgr, st, runtime := newChatManager(t, launcher)
	if _, _, _, err := mgr.Spawn(context.Background(), ports.SpawnConfig{ProjectID: chatTestProject, Kind: domain.KindWorker, Harness: domain.HarnessDockerAgent}); !errors.Is(err, ports.ErrChatDriverUnavailable) {
		t.Fatal(err)
	}
	if runtime.created != 0 || len(st.sessions) != 0 {
		t.Fatal("unavailable Chat fell back or created durable state")
	}
}

func TestDockerAgentRejectsOnlyExplicitEffortBeforeSessionAllocation(t *testing.T) {
	for _, override := range []bool{false, true} {
		mgr, st, runtime := newChatManager(t, &recordingLauncher{})
		rec, _, _, err := mgr.Spawn(context.Background(), ports.SpawnConfig{
			ProjectID: chatTestProject, Kind: domain.KindWorker, Harness: domain.HarnessDockerAgent,
			AgentConfig: ports.AgentConfig{Effort: "high"}, EffortOverride: override,
		})
		if !override {
			// Inherited or unflagged effort clears silently, like every other
			// harness without an effort setting.
			if err != nil || rec.Metadata.Effort != "" {
				t.Fatalf("inherited effort: rec=%+v err=%v", rec, err)
			}
			continue
		}
		if !errors.Is(err, ports.ErrUnsupportedEffort) {
			t.Fatalf("override error=%v", err)
		}
		if len(st.sessions) != 0 || runtime.created != 0 {
			t.Fatal("unsupported effort allocated session or terminal runtime")
		}
	}
}

func TestChatSpawnDefaultRespectsProviderModes(t *testing.T) {
	for _, tc := range []struct {
		name               string
		requested, project ports.PermissionMode
		modes              []ports.PermissionMode
		want               ports.PermissionMode
		standalone         bool
	}{
		{name: "standalone Kimi", standalone: true, modes: []ports.PermissionMode{ports.PermissionModeDefault}, want: ports.PermissionModeDefault},
		{name: "unset Kimi", modes: []ports.PermissionMode{ports.PermissionModeDefault}, want: ports.PermissionModeDefault},
		{name: "explicit auto", requested: ports.PermissionModeAuto, modes: []ports.PermissionMode{ports.PermissionModeDefault}, want: ports.PermissionModeAuto},
		{name: "project auto", project: ports.PermissionModeAuto, modes: []ports.PermissionMode{ports.PermissionModeDefault}, want: ports.PermissionModeAuto},
		{name: "supported auto", modes: ports.PermissionModesStrictestFirst, want: ports.PermissionModeAuto},
		{name: "no substitution for multiple modes", modes: []ports.PermissionMode{ports.PermissionModeDefault, ports.PermissionModeBypassPermissions}, want: ports.PermissionModeAuto},
		{name: "no implicit bypass", modes: []ports.PermissionMode{ports.PermissionModeBypassPermissions}, want: ports.PermissionModeAuto},
	} {
		t.Run(tc.name, func(t *testing.T) {
			launcher := &recordingLauncher{permissionModes: tc.modes}
			mgr, st, _ := newChatManager(t, launcher)
			project := st.projects[string(chatTestProject)]
			project.Config.AgentConfig.Permissions = tc.project
			st.projects[string(chatTestProject)] = project
			projectID := chatTestProject
			if tc.standalone {
				projectID = ""
			}
			_, _, _, err := mgr.Spawn(context.Background(), ports.SpawnConfig{ProjectID: projectID, Kind: domain.KindWorker, Harness: domain.HarnessKimi, RequestedMode: domain.SessionModeChat, AgentConfig: ports.AgentConfig{Permissions: tc.requested}})
			if !slices.Contains(tc.modes, tc.want) {
				if !errors.Is(err, ports.ErrChatPermissionModeUnsupported) {
					t.Fatalf("rejection = %v", err)
				}
				if len(launcher.started) != 0 || len(st.sessions) != 0 {
					t.Fatal("unsupported permission created a session or controller")
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if len(launcher.preflightPermissions) != 1 || launcher.preflightPermissions[0] != tc.want {
				t.Fatalf("preflight = %v; want %s", launcher.preflightPermissions, tc.want)
			}
			if len(launcher.started) != 1 || launcher.started[0].Permissions != tc.want {
				t.Fatalf("launch = %+v; want %s", launcher.started, tc.want)
			}
		})
	}
}

type recordedChatRoute struct {
	sessionID            domain.SessionID
	harness              domain.AgentHarness
	nativeID             string
	controllerGeneration string
	providerHint         string
}

type recordingChatRouteUsage struct {
	mu      sync.Mutex
	records []recordedChatRoute
}

func (r *recordingChatRouteUsage) RecordChatRoute(_ context.Context, sessionID domain.SessionID, harness domain.AgentHarness, nativeSessionID, controllerGeneration, providerHint string) error {
	r.mu.Lock()
	r.records = append(r.records, recordedChatRoute{
		sessionID:            sessionID,
		harness:              harness,
		nativeID:             nativeSessionID,
		controllerGeneration: controllerGeneration,
		providerHint:         providerHint,
	})
	r.mu.Unlock()
	return nil
}

func overrideClaudeManagedSettingsDir(t *testing.T, dir string) {
	t.Helper()
	previousDir := claudeManagedSettingsDir
	claudeManagedSettingsDir = func() string { return dir }
	previousOS := readClaudeOSManagedPolicy
	readClaudeOSManagedPolicy = func(context.Context) (claudeManagedPolicyDoc, claudeManagedPolicyDoc) {
		return claudeManagedPolicyDoc{}, claudeManagedPolicyDoc{}
	}
	t.Cleanup(func() {
		claudeManagedSettingsDir = previousDir
		readClaudeOSManagedPolicy = previousOS
	})
}

func overrideClaudeOSManagedPolicy(t *testing.T, fn func(context.Context) (claudeManagedPolicyDoc, claudeManagedPolicyDoc)) {
	t.Helper()
	previous := readClaudeOSManagedPolicy
	readClaudeOSManagedPolicy = fn
	t.Cleanup(func() { readClaudeOSManagedPolicy = previous })
}

func TestClaudeChatSpawnRecordsUsageProviderHintFromLaunchEnv(t *testing.T) {
	for _, tc := range []struct {
		name string
		env  map[string]string
		want string
	}{
		{name: "bedrock", env: map[string]string{"CLAUDE_CODE_USE_BEDROCK": "1"}, want: "bedrock"},
		{name: "vertex", env: map[string]string{"CLAUDE_CODE_USE_VERTEX": "true"}, want: "vertex_ai"},
		{name: "foundry", env: map[string]string{"CLAUDE_CODE_USE_FOUNDRY": "1"}, want: pricing.UnidentifiedBillingRoute},
		{name: "zai", env: map[string]string{"ANTHROPIC_BASE_URL": "https://api.z.ai/v1", "ANTHROPIC_API_KEY": "sk-test"}, want: "zai"},
		{name: "default anthropic", env: nil, want: "anthropic"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			overrideClaudeManagedSettingsDir(t, t.TempDir())
			t.Setenv("CLAUDE_CONFIG_DIR", t.TempDir())
			t.Setenv("CLAUDE_CODE_USE_BEDROCK", "")
			t.Setenv("CLAUDE_CODE_USE_VERTEX", "")
			t.Setenv("CLAUDE_CODE_USE_FOUNDRY", "")
			t.Setenv("ANTHROPIC_BASE_URL", "")
			launcher := &recordingLauncher{providerConversationID: "claude-native-1"}
			mgr, st, _ := newChatManager(t, launcher)
			mgr.workspace = &fakeWorkspace{path: t.TempDir()}
			mgr.runBackground = func(work func()) { work() }
			routes := &recordingChatRouteUsage{}
			mgr.SetChatUsageRouteRecorder(routes)
			project := st.projects[string(chatTestProject)]
			project.Config.Env = tc.env
			st.projects[string(chatTestProject)] = project

			rec, _, _, err := mgr.Spawn(context.Background(), ports.SpawnConfig{
				ProjectID:     chatTestProject,
				Kind:          domain.KindWorker,
				Harness:       domain.HarnessClaudeCode,
				RequestedMode: domain.SessionModeChat,
			})
			if err != nil {
				t.Fatalf("Spawn: %v", err)
			}
			routes.mu.Lock()
			got := append([]recordedChatRoute(nil), routes.records...)
			routes.mu.Unlock()
			if len(got) != 1 || got[0].sessionID != rec.ID || got[0].harness != domain.HarnessClaudeCode || got[0].nativeID != "claude-native-1" || got[0].controllerGeneration != "gen-1" || got[0].providerHint != tc.want {
				t.Fatalf("recorded chat routes = %+v, want 1 entry for (%s, claude-code, claude-native-1, gen-1, %q)", got, rec.ID, tc.want)
			}
		})
	}
}

func TestClaudeChatSpawnResolvesUsageProviderHintFromClaudeSettings(t *testing.T) {
	writeSettings := func(t *testing.T, dir, name, body string) {
		t.Helper()
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	for _, tc := range []struct {
		name                   string
		daemonEnv              map[string]string
		homeSettings           string
		localSettings          string
		workspaceSettings      string
		workspaceLocalSettings string
		customDirJSON          string
		relativeConfigDirJSON  string
		relativeConfigInDaemon bool
		projectEnv             map[string]string
		want                   string
	}{
		{
			name:         "bedrock from default home settings.json",
			homeSettings: `{"env":{"CLAUDE_CODE_USE_BEDROCK":"1"}}`,
			want:         "bedrock",
		},
		{
			name:         "base url from settings.json",
			homeSettings: `{"env":{"ANTHROPIC_BASE_URL":"https://api.z.ai/api/anthropic"}}`,
			want:         "zai",
		},
		{
			name:          "configDir settings.local.json is ignored for a separate workspace",
			localSettings: `{"env":{"ANTHROPIC_BASE_URL":"https://api.z.ai/v1"}}`,
			want:          "anthropic",
		},
		{
			name:                   "workspace settings.local.json applies while configDir settings.local.json is ignored",
			localSettings:          `{"env":{"CLAUDE_CODE_USE_BEDROCK":"1"}}`,
			workspaceLocalSettings: `{"env":{"ANTHROPIC_BASE_URL":"https://api.z.ai/v1"}}`,
			want:                   "zai",
		},
		{
			name:              "workspace settings.json overrides home settings.json",
			homeSettings:      `{"env":{"CLAUDE_CODE_USE_BEDROCK":"1"}}`,
			workspaceSettings: `{"env":{"CLAUDE_CODE_USE_BEDROCK":"0","ANTHROPIC_BASE_URL":"https://api.z.ai/v1"}}`,
			want:              "zai",
		},
		{
			name:                   "workspace settings.local.json overrides workspace settings and daemon env",
			daemonEnv:              map[string]string{"ANTHROPIC_BASE_URL": "https://api.anthropic.com"},
			homeSettings:           `{"env":{"CLAUDE_CODE_USE_BEDROCK":"1"}}`,
			workspaceSettings:      `{"env":{"CLAUDE_CODE_USE_BEDROCK":"0"}}`,
			workspaceLocalSettings: `{"env":{"ANTHROPIC_BASE_URL":"https://api.z.ai/v1"}}`,
			want:                   "zai",
		},
		{
			name:         "foundry from settings.json",
			homeSettings: `{"env":{"CLAUDE_CODE_USE_FOUNDRY":"1"}}`,
			want:         pricing.UnidentifiedBillingRoute,
		},
		{
			name:         "user settings.json overrides plain launch env",
			homeSettings: `{"env":{"ANTHROPIC_BASE_URL":"https://api.z.ai/api/anthropic"}}`,
			projectEnv: map[string]string{
				"ANTHROPIC_BASE_URL": "https://api.anthropic.com",
			},
			want: "zai",
		},
		{
			name:              "workspace settings.json overrides plain launch env",
			workspaceSettings: `{"env":{"CLAUDE_CODE_USE_BEDROCK":"0","ANTHROPIC_BASE_URL":"https://api.z.ai/v1"}}`,
			projectEnv: map[string]string{
				"CLAUDE_CODE_USE_BEDROCK": "1",
				"ANTHROPIC_BASE_URL":      "https://api.anthropic.com",
			},
			want: "zai",
		},
		{
			name:                   "workspace settings.local.json overrides plain launch env",
			workspaceLocalSettings: `{"env":{"CLAUDE_CODE_USE_BEDROCK":"0","ANTHROPIC_BASE_URL":"https://api.z.ai/v1"}}`,
			projectEnv: map[string]string{
				"CLAUDE_CODE_USE_BEDROCK": "1",
				"ANTHROPIC_BASE_URL":      "https://api.anthropic.com",
			},
			want: "zai",
		},
		{
			name:         "explicit launch env overrides daemon env when settings omit key",
			daemonEnv:    map[string]string{"CLAUDE_CODE_USE_BEDROCK": "1", "ANTHROPIC_BASE_URL": "https://api.anthropic.com"},
			homeSettings: `{"env":{"CLAUDE_CODE_USE_VERTEX":"0"}}`,
			projectEnv: map[string]string{
				"CLAUDE_CODE_USE_BEDROCK": "0",
				"ANTHROPIC_BASE_URL":      "https://api.z.ai/v1",
			},
			want: "zai",
		},
		{
			name:          "launch env CLAUDE_CONFIG_DIR overrides default home",
			homeSettings:  `{"env":{"CLAUDE_CODE_USE_BEDROCK":"1"}}`,
			customDirJSON: `{"env":{"ANTHROPIC_BASE_URL":"https://api.z.ai/v1"}}`,
			want:          "zai",
		},
		{
			name:                  "relative launch CLAUDE_CONFIG_DIR resolves against workspace",
			homeSettings:          `{"env":{"CLAUDE_CODE_USE_BEDROCK":"1"}}`,
			relativeConfigDirJSON: `{"env":{"ANTHROPIC_BASE_URL":"https://api.z.ai/v1"}}`,
			projectEnv:            map[string]string{"CLAUDE_CONFIG_DIR": "./claude-config"},
			want:                  "zai",
		},
		{
			name:                   "relative process CLAUDE_CONFIG_DIR resolves against workspace",
			homeSettings:           `{"env":{"CLAUDE_CODE_USE_BEDROCK":"1"}}`,
			relativeConfigDirJSON:  `{"env":{"ANTHROPIC_BASE_URL":"https://api.z.ai/v1"}}`,
			relativeConfigInDaemon: true,
			want:                   "zai",
		},
		{
			name:      "daemon env fallback applies when settings omit route",
			daemonEnv: map[string]string{"CLAUDE_CODE_USE_BEDROCK": "1"},
			want:      "bedrock",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			overrideClaudeManagedSettingsDir(t, t.TempDir())
			fakeHome := t.TempDir()
			workspace := t.TempDir()
			t.Setenv("HOME", fakeHome)
			t.Setenv("USERPROFILE", fakeHome)
			t.Setenv("CLAUDE_CONFIG_DIR", "")
			t.Setenv("CLAUDE_CODE_USE_BEDROCK", "")
			t.Setenv("CLAUDE_CODE_USE_VERTEX", "")
			t.Setenv("CLAUDE_CODE_USE_FOUNDRY", "")
			t.Setenv("ANTHROPIC_BASE_URL", "")
			for k, v := range tc.daemonEnv {
				t.Setenv(k, v)
			}

			defaultConfigDir := filepath.Join(fakeHome, ".claude")
			if tc.homeSettings != "" {
				writeSettings(t, defaultConfigDir, "settings.json", tc.homeSettings)
			}
			if tc.localSettings != "" {
				writeSettings(t, defaultConfigDir, "settings.local.json", tc.localSettings)
			}
			workspaceClaudeDir := filepath.Join(workspace, ".claude")
			if tc.workspaceSettings != "" {
				writeSettings(t, workspaceClaudeDir, "settings.json", tc.workspaceSettings)
			}
			if tc.workspaceLocalSettings != "" {
				writeSettings(t, workspaceClaudeDir, "settings.local.json", tc.workspaceLocalSettings)
			}
			if tc.relativeConfigDirJSON != "" {
				writeSettings(t, filepath.Join(workspace, "claude-config"), "settings.json", tc.relativeConfigDirJSON)
			}
			if tc.relativeConfigInDaemon {
				t.Setenv("CLAUDE_CONFIG_DIR", "./claude-config")
			}

			env := make(map[string]string, len(tc.projectEnv)+1)
			for k, v := range tc.projectEnv {
				env[k] = v
			}
			if tc.customDirJSON != "" {
				customDir := t.TempDir()
				writeSettings(t, customDir, "settings.json", tc.customDirJSON)
				env["CLAUDE_CONFIG_DIR"] = customDir
			}

			launcher := &recordingLauncher{providerConversationID: "claude-native-settings"}
			mgr, st, _ := newChatManager(t, launcher)
			mgr.workspace = &fakeWorkspace{path: workspace}
			mgr.runBackground = func(work func()) { work() }
			routes := &recordingChatRouteUsage{}
			mgr.SetChatUsageRouteRecorder(routes)
			project := st.projects[string(chatTestProject)]
			project.Config.Env = env
			st.projects[string(chatTestProject)] = project

			rec, _, _, err := mgr.Spawn(context.Background(), ports.SpawnConfig{
				ProjectID:     chatTestProject,
				Kind:          domain.KindWorker,
				Harness:       domain.HarnessClaudeCode,
				RequestedMode: domain.SessionModeChat,
			})
			if err != nil {
				t.Fatalf("Spawn: %v", err)
			}
			routes.mu.Lock()
			got := append([]recordedChatRoute(nil), routes.records...)
			routes.mu.Unlock()
			if len(got) != 1 || got[0].sessionID != rec.ID || got[0].providerHint != tc.want {
				t.Fatalf("recorded chat routes = %+v, want 1 entry with providerHint=%q", got, tc.want)
			}
		})
	}
}

func TestClaudeChatRouteWriteFencedToLatestLaunch(t *testing.T) {
	overrideClaudeManagedSettingsDir(t, t.TempDir())
	t.Setenv("CLAUDE_CONFIG_DIR", t.TempDir())
	t.Setenv("CLAUDE_CODE_USE_BEDROCK", "")
	t.Setenv("CLAUDE_CODE_USE_VERTEX", "")
	t.Setenv("CLAUDE_CODE_USE_FOUNDRY", "")
	t.Setenv("ANTHROPIC_BASE_URL", "")

	workspace := t.TempDir()
	launcher := &recordingLauncher{providerConversationID: "claude-native-fence"}
	mgr, st, _ := newChatManager(t, launcher)
	mgr.workspace = &fakeWorkspace{path: workspace}

	var queued []func()
	mgr.runBackground = func(work func()) {
		queued = append(queued, work)
	}
	routes := &recordingChatRouteUsage{}
	mgr.SetChatUsageRouteRecorder(routes)

	rec, _, _, err := mgr.Spawn(context.Background(), ports.SpawnConfig{
		ProjectID:     chatTestProject,
		Kind:          domain.KindWorker,
		Harness:       domain.HarnessClaudeCode,
		RequestedMode: domain.SessionModeChat,
	})
	if err != nil {
		t.Fatalf("Spawn: %v", err)
	}
	if len(queued) != 1 {
		t.Fatalf("queued background writes after launch 1 = %d, want 1", len(queued))
	}

	project := st.projects[string(chatTestProject)]
	project.Config.Env = map[string]string{"CLAUDE_CODE_USE_BEDROCK": "1"}
	st.projects[string(chatTestProject)] = project

	if _, err := mgr.resumeChatController(
		context.Background(),
		"resume",
		st.sessions[rec.ID],
		project,
		ports.WorkspaceInfo{Path: workspace, Branch: "main"},
		false,
		false,
		"gen-2",
	); err != nil {
		t.Fatalf("resumeChatController: %v", err)
	}
	if len(queued) != 2 {
		t.Fatalf("queued background writes after launch 2 = %d, want 2", len(queued))
	}

	queued[1]()
	queued[0]()

	routes.mu.Lock()
	got := append([]recordedChatRoute(nil), routes.records...)
	routes.mu.Unlock()
	if len(got) != 1 || got[0].controllerGeneration != "gen-2" || got[0].providerHint != "bedrock" {
		t.Fatalf("recorded chat routes = %+v, want only gen-2 bedrock (stale gen-1 dropped)", got)
	}
}

func TestReadClaudeSettingsEnvHonorsCancelAndSkipsNonRegularFiles(t *testing.T) {
	dir := t.TempDir()
	workspace := t.TempDir()
	wsClaudeDir := filepath.Join(workspace, ".claude")
	if err := os.Mkdir(filepath.Join(dir, "settings.json"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(wsClaudeDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(wsClaudeDir, "settings.local.json"), []byte(`{"env":{"CLAUDE_CODE_USE_BEDROCK":"1","CLAUDE_CODE_USE_VERTEX":null}}`), 0o600); err != nil {
		t.Fatal(err)
	}

	got := readClaudeSettingsEnv(context.Background(), dir, workspace)
	if got["CLAUDE_CODE_USE_BEDROCK"] != "1" {
		t.Fatalf("readClaudeSettingsEnv with directory settings.json = %v, want bedrock from workspace settings.local.json", got)
	}
	if _, ok := got["CLAUDE_CODE_USE_VERTEX"]; ok {
		t.Fatalf("readClaudeSettingsEnv included null env entry: %v", got)
	}

	cancelled, cancel := context.WithCancel(context.Background())
	cancel()
	if got := readClaudeSettingsEnv(cancelled, dir, workspace); got != nil {
		t.Fatalf("readClaudeSettingsEnv(cancelled) = %v, want nil", got)
	}

	managedDir := t.TempDir()
	overrideClaudeManagedSettingsDir(t, managedDir)
	if err := os.Mkdir(filepath.Join(managedDir, "managed-settings.json"), 0o755); err != nil {
		t.Fatal(err)
	}
	dropInDir := filepath.Join(managedDir, "managed-settings.d")
	if err := os.MkdirAll(filepath.Join(dropInDir, "05-subdir.json"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dropInDir, "10-gateway.json"), []byte(`{"env":{"ANTHROPIC_BASE_URL":"https://gateway.corp.example/v1","CLAUDE_CODE_USE_BEDROCK":null}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dropInDir, "20-null.json"), []byte(`{"env":{"ANTHROPIC_BASE_URL":null}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dropInDir, ".99-hidden.json"), []byte(`{"env":{"ANTHROPIC_BASE_URL":"https://api.anthropic.com"}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dropInDir, "99-ignored.txt"), []byte(`{"env":{"ANTHROPIC_BASE_URL":"https://api.anthropic.com"}}`), 0o600); err != nil {
		t.Fatal(err)
	}

	gotManaged := readClaudeManagedSettingsEnv(context.Background())
	if gotManaged["ANTHROPIC_BASE_URL"] != "https://gateway.corp.example/v1" {
		t.Fatalf("readClaudeManagedSettingsEnv = %v, want gateway URL from 10-gateway.json", gotManaged)
	}
	if _, ok := gotManaged["CLAUDE_CODE_USE_BEDROCK"]; ok {
		t.Fatalf("readClaudeManagedSettingsEnv included null env entry: %v", gotManaged)
	}
	if got := readClaudeManagedSettingsEnv(cancelled); got != nil {
		t.Fatalf("readClaudeManagedSettingsEnv(cancelled) = %v, want nil", got)
	}
}

func TestClaudeChatSpawnResolvesUsageProviderHintFromManagedSettings(t *testing.T) {
	if got := claudeManagedSettingsDirForOS("darwin"); got != "/Library/Application Support/ClaudeCode" {
		t.Fatalf("darwin managed settings dir = %q", got)
	}
	if got := claudeManagedSettingsDirForOS("windows"); got != `C:\Program Files\ClaudeCode` {
		t.Fatalf("windows managed settings dir = %q", got)
	}
	if got := claudeManagedSettingsDirForOS("linux"); got != "/etc/claude-code" {
		t.Fatalf("linux managed settings dir = %q", got)
	}

	for _, tc := range []struct {
		name           string
		managedJSON    string
		managedDropIns map[string]string
		homeSettings   string
		workspaceLocal string
		projectEnv     map[string]string
		daemonEnv      map[string]string
		want           string
	}{
		{
			name:        "custom gateway set only in managed-settings.json",
			managedJSON: `{"env":{"ANTHROPIC_BASE_URL":"https://gateway.corp.example/v1"}}`,
			want:        pricing.UnidentifiedBillingRoute,
		},
		{
			name:        "zai set only in managed-settings.json",
			managedJSON: `{"env":{"ANTHROPIC_BASE_URL":"https://api.z.ai/v1"}}`,
			want:        "zai",
		},
		{
			name:        "managed-settings.d overrides managed-settings.json in sorted order",
			managedJSON: `{"env":{"ANTHROPIC_BASE_URL":"https://api.anthropic.com"}}`,
			managedDropIns: map[string]string{
				"10-zai.json":     `{"env":{"ANTHROPIC_BASE_URL":"https://api.z.ai/v1"}}`,
				"20-gateway.json": `{"env":{"ANTHROPIC_BASE_URL":"https://gateway.corp.example/v1"}}`,
				".30-hidden.json": `{"env":{"ANTHROPIC_BASE_URL":"https://api.anthropic.com"}}`,
			},
			want: pricing.UnidentifiedBillingRoute,
		},
		{
			name:           "managed-settings.json overrides user/workspace settings, launch env, and daemon env",
			managedJSON:    `{"env":{"CLAUDE_CODE_USE_BEDROCK":"0","ANTHROPIC_BASE_URL":"https://gateway.corp.example/v1"}}`,
			homeSettings:   `{"env":{"CLAUDE_CODE_USE_BEDROCK":"1"}}`,
			workspaceLocal: `{"env":{"ANTHROPIC_BASE_URL":"https://api.z.ai/v1"}}`,
			projectEnv:     map[string]string{"CLAUDE_CODE_USE_BEDROCK": "1", "ANTHROPIC_BASE_URL": "https://api.anthropic.com"},
			daemonEnv:      map[string]string{"CLAUDE_CODE_USE_BEDROCK": "1", "ANTHROPIC_BASE_URL": "https://api.anthropic.com"},
			want:           pricing.UnidentifiedBillingRoute,
		},
		{
			name:        "managed-settings.d policyHelper resolves to unidentified",
			managedJSON: `{"env":{"ANTHROPIC_BASE_URL":"https://api.anthropic.com"}}`,
			managedDropIns: map[string]string{
				"10-helper.json": `{"policyHelper":{"path":"/usr/local/bin/claude-policy"}}`,
			},
			want: pricing.UnidentifiedBillingRoute,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			managedDir := t.TempDir()
			overrideClaudeManagedSettingsDir(t, managedDir)
			fakeHome := t.TempDir()
			workspace := t.TempDir()
			t.Setenv("HOME", fakeHome)
			t.Setenv("USERPROFILE", fakeHome)
			t.Setenv("CLAUDE_CONFIG_DIR", "")
			t.Setenv("CLAUDE_CODE_USE_BEDROCK", "")
			t.Setenv("CLAUDE_CODE_USE_VERTEX", "")
			t.Setenv("CLAUDE_CODE_USE_FOUNDRY", "")
			t.Setenv("ANTHROPIC_BASE_URL", "")
			for k, v := range tc.daemonEnv {
				t.Setenv(k, v)
			}

			if tc.managedJSON != "" {
				if err := os.WriteFile(filepath.Join(managedDir, "managed-settings.json"), []byte(tc.managedJSON), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			if len(tc.managedDropIns) > 0 {
				dropInDir := filepath.Join(managedDir, "managed-settings.d")
				if err := os.MkdirAll(dropInDir, 0o755); err != nil {
					t.Fatal(err)
				}
				for name, body := range tc.managedDropIns {
					if err := os.WriteFile(filepath.Join(dropInDir, name), []byte(body), 0o600); err != nil {
						t.Fatal(err)
					}
				}
			}
			if tc.homeSettings != "" {
				dir := filepath.Join(fakeHome, ".claude")
				if err := os.MkdirAll(dir, 0o755); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(filepath.Join(dir, "settings.json"), []byte(tc.homeSettings), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			if tc.workspaceLocal != "" {
				dir := filepath.Join(workspace, ".claude")
				if err := os.MkdirAll(dir, 0o755); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(filepath.Join(dir, "settings.local.json"), []byte(tc.workspaceLocal), 0o600); err != nil {
					t.Fatal(err)
				}
			}

			launcher := &recordingLauncher{providerConversationID: "claude-native-managed"}
			mgr, st, _ := newChatManager(t, launcher)
			mgr.workspace = &fakeWorkspace{path: workspace}
			mgr.runBackground = func(work func()) { work() }
			routes := &recordingChatRouteUsage{}
			mgr.SetChatUsageRouteRecorder(routes)
			project := st.projects[string(chatTestProject)]
			project.Config.Env = tc.projectEnv
			st.projects[string(chatTestProject)] = project

			rec, _, _, err := mgr.Spawn(context.Background(), ports.SpawnConfig{
				ProjectID:     chatTestProject,
				Kind:          domain.KindWorker,
				Harness:       domain.HarnessClaudeCode,
				RequestedMode: domain.SessionModeChat,
			})
			if err != nil {
				t.Fatalf("Spawn: %v", err)
			}
			routes.mu.Lock()
			got := append([]recordedChatRoute(nil), routes.records...)
			routes.mu.Unlock()
			if len(got) != 1 || got[0].sessionID != rec.ID || got[0].providerHint != tc.want {
				t.Fatalf("recorded chat routes = %+v, want 1 entry with providerHint=%q", got, tc.want)
			}
		})
	}
}

func TestEffectiveClaudeManagedPolicyJSONParsing(t *testing.T) {
	for _, tc := range []struct {
		name             string
		raw              string
		isPlist          bool
		wantEnv          map[string]string
		wantPolicy       bool
		wantPolicyHelper bool
		wantMergeSources bool
		wantUnreadable   bool
	}{
		{
			name:       "top level env with coerced bool and int values",
			raw:        `{"env":{"ANTHROPIC_BASE_URL":"https://api.z.ai/v1","CLAUDE_CODE_USE_BEDROCK":1,"CLAUDE_CODE_USE_VERTEX":false,"IGNORED_NULL":null}}`,
			isPlist:    true,
			wantEnv:    map[string]string{"ANTHROPIC_BASE_URL": "https://api.z.ai/v1", "CLAUDE_CODE_USE_BEDROCK": "1", "CLAUDE_CODE_USE_VERTEX": "false"},
			wantPolicy: true,
		},
		{
			name:       "plist unwraps Settings JSON string",
			raw:        `{"Settings":"{\"env\":{\"ANTHROPIC_BASE_URL\":\"https://gateway.corp.example/v1\"}}"}`,
			isPlist:    true,
			wantEnv:    map[string]string{"ANTHROPIC_BASE_URL": "https://gateway.corp.example/v1"},
			wantPolicy: true,
		},
		{
			name:       "plist unwraps Settings dict and top level overrides",
			raw:        `{"Settings":{"env":{"ANTHROPIC_BASE_URL":"https://api.anthropic.com"}},"env":{"ANTHROPIC_BASE_URL":"https://api.z.ai/v1"}}`,
			isPlist:    true,
			wantEnv:    map[string]string{"ANTHROPIC_BASE_URL": "https://api.z.ai/v1"},
			wantPolicy: true,
		},
		{
			name:             "merge behavior and ignored admin union env key",
			raw:              `{"managedSourcesBehavior":"merge","env":{"CLAUDE_CODE_DISABLE_ADMIN_ENV_UNION":"1","CLAUDE_CONFIG_DIR":"   ","ANTHROPIC_BASE_URL":"https://api.z.ai/v1"}}`,
			isPlist:          false,
			wantEnv:          map[string]string{"ANTHROPIC_BASE_URL": "https://api.z.ai/v1"},
			wantPolicy:       true,
			wantMergeSources: true,
		},
		{
			name:             "metadata only document has no policy content",
			raw:              `{"managedSourcesBehavior":"merge","wslInheritsWindowsSettings":true,"$schema":"https://example.invalid/schema.json"}`,
			isPlist:          false,
			wantPolicy:       false,
			wantMergeSources: true,
		},
		{
			name:             "policyHelper marks policy helper present",
			raw:              `{"policyHelper":{"path":"/usr/local/bin/claude-policy"}}`,
			isPlist:          false,
			wantPolicy:       true,
			wantPolicyHelper: true,
		},
		{
			name:       "empty policyHelper path is ignored",
			raw:        `{"policyHelper":{"path":"  "}}`,
			isPlist:    false,
			wantPolicy: true,
		},
		{
			name:       "null policyHelper is ignored",
			raw:        `{"policyHelper":null}`,
			isPlist:    false,
			wantPolicy: false,
		},
		{
			name:           "invalid json is unreadable",
			raw:            `{broken`,
			isPlist:        false,
			wantUnreadable: true,
		},
		{
			name:           "non-object json is unreadable",
			raw:            `["not","an","object"]`,
			isPlist:        true,
			wantUnreadable: true,
		},
		{
			name:           "non-object env is unreadable",
			raw:            `{"env":"bad"}`,
			isPlist:        false,
			wantUnreadable: true,
		},
		{
			name:           "malformed Settings string in plist is unreadable",
			raw:            `{"Settings":"{bad-json"}`,
			isPlist:        true,
			wantUnreadable: true,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := parseClaudeManagedPolicyJSON([]byte(tc.raw), tc.isPlist)
			if got.unreadable != tc.wantUnreadable {
				t.Fatalf("unreadable = %v, want %v (doc=%+v)", got.unreadable, tc.wantUnreadable, got)
			}
			if tc.wantUnreadable {
				return
			}
			if got.hasPolicyContent != tc.wantPolicy {
				t.Fatalf("hasPolicyContent = %v, want %v", got.hasPolicyContent, tc.wantPolicy)
			}
			if got.hasPolicyHelper != tc.wantPolicyHelper {
				t.Fatalf("hasPolicyHelper = %v, want %v", got.hasPolicyHelper, tc.wantPolicyHelper)
			}
			if got.mergeSources != tc.wantMergeSources {
				t.Fatalf("mergeSources = %v, want %v", got.mergeSources, tc.wantMergeSources)
			}
			if !reflect.DeepEqual(got.env, tc.wantEnv) {
				t.Fatalf("env = %#v, want %#v", got.env, tc.wantEnv)
			}
		})
	}
}

func TestClaudeChatSpawnResolvesUsageProviderHintFromOSManagedPolicy(t *testing.T) {
	for _, tc := range []struct {
		name             string
		osAdminJSON      string
		osAdminRaw       *claudeManagedPolicyDoc
		osAdminConfigDir string
		osUserJSON       string
		osUserRaw        *claudeManagedPolicyDoc
		managedJSON      string
		homeSettings     string
		workspaceLocal   string
		projectEnv       map[string]string
		daemonEnv        map[string]string
		want             string
	}{
		{
			name:        "gateway url set only in OS managed admin policy",
			osAdminJSON: `{"env":{"ANTHROPIC_BASE_URL":"https://gateway.corp.example/v1"}}`,
			want:        pricing.UnidentifiedBillingRoute,
		},
		{
			name:        "zai url set only in OS managed admin policy",
			osAdminJSON: `{"env":{"ANTHROPIC_BASE_URL":"https://api.z.ai/v1"}}`,
			want:        "zai",
		},
		{
			name:       "gateway url set only in Windows HKCU policy when no admin policy exists",
			osUserJSON: `{"env":{"ANTHROPIC_BASE_URL":"https://api.z.ai/v1"}}`,
			want:       "zai",
		},
		{
			name:       "unreadable OS admin policy returns unidentified instead of anthropic",
			osAdminRaw: &claudeManagedPolicyDoc{unreadable: true},
			want:       pricing.UnidentifiedBillingRoute,
		},
		{
			name:        "unreadable OS admin policy overrides lower route hints as unidentified",
			osAdminRaw:  &claudeManagedPolicyDoc{unreadable: true},
			managedJSON: `{"env":{"CLAUDE_CODE_USE_BEDROCK":"1"}}`,
			projectEnv:  map[string]string{"CLAUDE_CODE_USE_BEDROCK": "1"},
			daemonEnv:   map[string]string{"ANTHROPIC_BASE_URL": "https://api.anthropic.com"},
			want:        pricing.UnidentifiedBillingRoute,
		},
		{
			name:      "unreadable Windows HKCU policy returns unidentified when no admin policy exists",
			osUserRaw: &claudeManagedPolicyDoc{unreadable: true},
			want:      pricing.UnidentifiedBillingRoute,
		},
		{
			name:           "OS admin policy overrides managed-settings.json, user/workspace settings, launch env, and daemon env",
			osAdminJSON:    `{"env":{"CLAUDE_CODE_USE_BEDROCK":"0","ANTHROPIC_BASE_URL":"https://gateway.corp.example/v1"}}`,
			managedJSON:    `{"env":{"CLAUDE_CODE_USE_BEDROCK":"1","ANTHROPIC_BASE_URL":"https://api.anthropic.com"}}`,
			homeSettings:   `{"env":{"CLAUDE_CODE_USE_BEDROCK":"1"}}`,
			workspaceLocal: `{"env":{"ANTHROPIC_BASE_URL":"https://api.z.ai/v1"}}`,
			projectEnv:     map[string]string{"CLAUDE_CODE_USE_BEDROCK": "1", "ANTHROPIC_BASE_URL": "https://api.anthropic.com"},
			daemonEnv:      map[string]string{"CLAUDE_CODE_USE_BEDROCK": "1", "ANTHROPIC_BASE_URL": "https://api.anthropic.com"},
			want:           pricing.UnidentifiedBillingRoute,
		},
		{
			name:        "default admin env union keeps non-overlapping managed-settings.json env",
			osAdminJSON: `{"disableTelemetry":true}`,
			managedJSON: `{"env":{"ANTHROPIC_BASE_URL":"https://api.z.ai/v1"}}`,
			want:        "zai",
		},
		{
			name:        "disable admin env union lets OS admin policy block managed-settings.json env",
			osAdminJSON: `{"disableTelemetry":true}`,
			managedJSON: `{"env":{"ANTHROPIC_BASE_URL":"https://api.z.ai/v1"}}`,
			daemonEnv:   map[string]string{"CLAUDE_CODE_DISABLE_ADMIN_ENV_UNION": "1"},
			want:        "anthropic",
		},
		{
			name:        "launch env disable admin env union overrides unset daemon env",
			osAdminJSON: `{"disableTelemetry":true}`,
			managedJSON: `{"env":{"ANTHROPIC_BASE_URL":"https://api.z.ai/v1"}}`,
			projectEnv:  map[string]string{"CLAUDE_CODE_DISABLE_ADMIN_ENV_UNION": "1"},
			want:        "anthropic",
		},
		{
			name:        "launch env false admin env union overrides daemon env",
			osAdminJSON: `{"disableTelemetry":true}`,
			managedJSON: `{"env":{"ANTHROPIC_BASE_URL":"https://api.z.ai/v1"}}`,
			projectEnv:  map[string]string{"CLAUDE_CODE_DISABLE_ADMIN_ENV_UNION": "0"},
			daemonEnv:   map[string]string{"CLAUDE_CODE_DISABLE_ADMIN_ENV_UNION": "1"},
			want:        "zai",
		},
		{
			name:        "managedSourcesBehavior merge still merges managed-settings.json env when union is disabled",
			osAdminJSON: `{"managedSourcesBehavior":"merge","disableTelemetry":true}`,
			managedJSON: `{"env":{"ANTHROPIC_BASE_URL":"https://api.z.ai/v1"}}`,
			daemonEnv:   map[string]string{"CLAUDE_CODE_DISABLE_ADMIN_ENV_UNION": "1"},
			want:        "zai",
		},
		{
			name:        "selected OS admin policyHelper resolves to unidentified",
			osAdminJSON: `{"policyHelper":{"path":"/usr/local/bin/claude-policy"}}`,
			want:        pricing.UnidentifiedBillingRoute,
		},
		{
			name:        "selected managed-settings.json policyHelper resolves to unidentified",
			managedJSON: `{"policyHelper":{"path":"/usr/local/bin/claude-policy"}}`,
			want:        pricing.UnidentifiedBillingRoute,
		},
		{
			name:       "HKCU policyHelper is ignored when no admin policy exists",
			osUserJSON: `{"policyHelper":{"path":"/usr/local/bin/claude-policy"},"env":{"ANTHROPIC_BASE_URL":"https://api.z.ai/v1"}}`,
			want:       "zai",
		},
		{
			name:        "suppressed HKCU policyHelper does not force unidentified when admin policy exists",
			osAdminJSON: `{"disableTelemetry":true}`,
			osUserJSON:  `{"policyHelper":{"path":"/usr/local/bin/claude-policy"}}`,
			want:        "anthropic",
		},
		{
			name:        "unselected managed-settings.json policyHelper ignored when launch env disables union",
			osAdminJSON: `{"disableTelemetry":true}`,
			managedJSON: `{"policyHelper":{"path":"/usr/local/bin/claude-policy"}}`,
			projectEnv:  map[string]string{"CLAUDE_CODE_DISABLE_ADMIN_ENV_UNION": "1"},
			want:        "anthropic",
		},
		{
			name:        "OS admin bedrock route preserved when lower managed-settings.json sets policyHelper",
			osAdminJSON: `{"env":{"CLAUDE_CODE_USE_BEDROCK":"1"}}`,
			managedJSON: `{"policyHelper":{"path":"/usr/local/bin/claude-policy"}}`,
			want:        "bedrock",
		},
		{
			name:        "merged managed-settings.json policyHelper ignored when OS admin policy is present",
			osAdminJSON: `{"managedSourcesBehavior":"merge","disableTelemetry":true}`,
			managedJSON: `{"policyHelper":{"path":"/usr/local/bin/claude-policy"},"env":{"ANTHROPIC_BASE_URL":"https://api.z.ai/v1"}}`,
			projectEnv:  map[string]string{"CLAUDE_CODE_DISABLE_ADMIN_ENV_UNION": "1"},
			want:        "zai",
		},
		{
			name:        "OS admin policy suppresses Windows HKCU user policy",
			osAdminJSON: `{"disableTelemetry":true}`,
			osUserJSON:  `{"env":{"ANTHROPIC_BASE_URL":"https://api.z.ai/v1"}}`,
			want:        "anthropic",
		},
		{
			name:        "managed-settings.json with policy content suppresses Windows HKCU user policy",
			managedJSON: `{"disableTelemetry":true}`,
			osUserJSON:  `{"env":{"ANTHROPIC_BASE_URL":"https://api.z.ai/v1"}}`,
			want:        "anthropic",
		},
		{
			name:        "managed-settings.json overrides even unreadable HKCU policy",
			managedJSON: `{"env":{"ANTHROPIC_BASE_URL":"https://api.z.ai/v1"}}`,
			osUserRaw:   &claudeManagedPolicyDoc{unreadable: true},
			want:        "zai",
		},
		{
			name:             "OS managed policy CLAUDE_CONFIG_DIR selects user settings directory",
			osAdminConfigDir: `{"env":{"ANTHROPIC_BASE_URL":"https://api.z.ai/v1"}}`,
			homeSettings:     `{"env":{"CLAUDE_CODE_USE_BEDROCK":"1"}}`,
			want:             "zai",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			managedDir := t.TempDir()
			overrideClaudeManagedSettingsDir(t, managedDir)
			var osAdminConfigDirPath string
			if tc.osAdminConfigDir != "" {
				osAdminConfigDirPath = t.TempDir()
				if err := os.WriteFile(filepath.Join(osAdminConfigDirPath, "settings.json"), []byte(tc.osAdminConfigDir), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			overrideClaudeOSManagedPolicy(t, func(context.Context) (claudeManagedPolicyDoc, claudeManagedPolicyDoc) {
				var admin, userDoc claudeManagedPolicyDoc
				if tc.osAdminRaw != nil {
					admin = *tc.osAdminRaw
				} else if tc.osAdminConfigDir != "" {
					admin = claudeManagedPolicyDoc{
						hasPolicyContent: true,
						env:              map[string]string{"CLAUDE_CONFIG_DIR": osAdminConfigDirPath},
					}
				} else if tc.osAdminJSON != "" {
					admin = parseClaudeManagedPolicyJSON([]byte(tc.osAdminJSON), true)
				}
				if tc.osUserRaw != nil {
					userDoc = *tc.osUserRaw
				} else if tc.osUserJSON != "" {
					userDoc = parseClaudeManagedPolicyJSON([]byte(tc.osUserJSON), false)
				}
				return admin, userDoc
			})

			fakeHome := t.TempDir()
			workspace := t.TempDir()
			t.Setenv("HOME", fakeHome)
			t.Setenv("USERPROFILE", fakeHome)
			t.Setenv("CLAUDE_CONFIG_DIR", "")
			t.Setenv("CLAUDE_CODE_USE_BEDROCK", "")
			t.Setenv("CLAUDE_CODE_USE_VERTEX", "")
			t.Setenv("CLAUDE_CODE_USE_FOUNDRY", "")
			t.Setenv("ANTHROPIC_BASE_URL", "")
			t.Setenv("CLAUDE_CODE_DISABLE_ADMIN_ENV_UNION", "")
			for k, v := range tc.daemonEnv {
				t.Setenv(k, v)
			}

			if tc.managedJSON != "" {
				if err := os.WriteFile(filepath.Join(managedDir, "managed-settings.json"), []byte(tc.managedJSON), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			if tc.homeSettings != "" {
				dir := filepath.Join(fakeHome, ".claude")
				if err := os.MkdirAll(dir, 0o755); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(filepath.Join(dir, "settings.json"), []byte(tc.homeSettings), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			if tc.workspaceLocal != "" {
				dir := filepath.Join(workspace, ".claude")
				if err := os.MkdirAll(dir, 0o755); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(filepath.Join(dir, "settings.local.json"), []byte(tc.workspaceLocal), 0o600); err != nil {
					t.Fatal(err)
				}
			}

			launcher := &recordingLauncher{providerConversationID: "claude-native-os-managed"}
			mgr, st, _ := newChatManager(t, launcher)
			mgr.workspace = &fakeWorkspace{path: workspace}
			mgr.runBackground = func(work func()) { work() }
			routes := &recordingChatRouteUsage{}
			mgr.SetChatUsageRouteRecorder(routes)
			project := st.projects[string(chatTestProject)]
			project.Config.Env = tc.projectEnv
			st.projects[string(chatTestProject)] = project

			rec, _, _, err := mgr.Spawn(context.Background(), ports.SpawnConfig{
				ProjectID:     chatTestProject,
				Kind:          domain.KindWorker,
				Harness:       domain.HarnessClaudeCode,
				RequestedMode: domain.SessionModeChat,
			})
			if err != nil {
				t.Fatalf("Spawn: %v", err)
			}
			routes.mu.Lock()
			got := append([]recordedChatRoute(nil), routes.records...)
			routes.mu.Unlock()
			if len(got) != 1 || got[0].sessionID != rec.ID || got[0].providerHint != tc.want {
				t.Fatalf("recorded chat routes = %+v, want 1 entry with providerHint=%q", got, tc.want)
			}
		})
	}
}

func TestClaudeLoginAtOpeningDispatch(t *testing.T) {
	for _, stage := range []string{"before-submit", "before-controller", "before-drain", "logout", "pinned", "legacy-custom", "removed"} {
		t.Run(stage, func(t *testing.T) {
			overrideClaudeManagedSettingsDir(t, t.TempDir())
			t.Setenv("HOME", t.TempDir())
			t.Setenv("CLAUDE_CONFIG_DIR", t.TempDir())
			t.Setenv("CLAUDE_SECURESTORAGE_CONFIG_DIR", t.TempDir())
			t.Setenv("CLAUDE_CODE_OAUTH_TOKEN", "synthetic-A")
			ctx := t.Context()
			launcher := &recordingLauncher{providerConversationID: "claude-native-1"}
			mgr, st, _ := newChatManager(t, launcher)
			mgr.workspace = &fakeWorkspace{path: t.TempDir()}
			mgr.runBackground = func(work func()) { work() }
			model := "claude-sonnet-4-6"
			revision := agentcreds.ClaudeLoginRevision(ctx, "", nil)
			if revision == "" {
				t.Fatal("missing revision")
			}
			catalog := ports.AgentModelCatalog{ModelLoginRevision: revision, Models: []ports.AgentModelInfo{{ID: model}}, RefreshState: "idle"}
			cfg := ports.SpawnConfig{ProjectID: chatTestProject, Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode, RequestedMode: domain.SessionModeChat, AgentConfig: ports.AgentConfig{Model: model}, ModelLoginRevision: revision, Async: true, Prompt: "test"}
			replace := func() { t.Setenv("CLAUDE_CODE_OAUTH_TOKEN", "synthetic-B") }
			switch stage {
			case "before-submit":
				replace()
			case "before-controller":
				mgr.runBackground = func(work func()) { replace(); work() }
			case "before-drain":
				launcher.beforeStart = func(ChatStart) { replace() }
			case "logout":
				launcher.beforeStart = func(ChatStart) { t.Setenv("CLAUDE_CODE_OAUTH_TOKEN", "") }
			case "pinned":
				var log []string
				accounts := newTransitionAccounts(&log)
				accounts.homeKey = "CLAUDE_CODE_OAUTH_TOKEN"
				accounts.homes["saved-a"] = "synthetic-A"
				mgr.agentAccounts = accounts
				cfg.AgentAccountID = "saved-a"
				replace()
			case "legacy-custom":
				cfg.ModelLoginRevision = ""
				cfg.AgentConfig.Model = "custom-model"
			case "removed":
				catalog.Models = nil
			}
			mgr.SetModelCatalog(tuningCatalog{catalog: catalog})
			rec, _, _, err := mgr.Spawn(ctx, cfg)
			if stage == "before-submit" || stage == "removed" {
				if !errors.Is(err, ports.ErrModelLoginChanged) || len(launcher.started) != 0 {
					t.Fatalf("stale submission started=%d err=%v", len(launcher.started), err)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if stage == "pinned" || stage == "legacy-custom" {
				if len(launcher.started) != 1 || launcher.started[0].Model != cfg.AgentConfig.Model || len(launcher.drained) != 1 {
					t.Fatalf("valid launch: starts=%d drains=%d", len(launcher.started), len(launcher.drained))
				}
				return
			}
			saved, found, err := st.GetSession(ctx, rec.ID)
			if err != nil || !found || saved.ProvisionState != domain.SessionProvisionFailed || saved.Metadata.ModelLoginRevision != revision || len(launcher.drained) != 0 {
				t.Fatalf("state=%s error=%s drains=%d err=%v", saved.ProvisionState, saved.ProvisionError, len(launcher.drained), err)
			}
			if stage == "before-controller" && len(launcher.started) != 0 {
				t.Fatal("started obsolete controller")
			}
			launcher.live = true
			if _, err := mgr.ResumeAgentWithMode(ctx, saved.ID); !errors.Is(err, ports.ErrModelLoginChanged) || len(launcher.drained) != 0 {
				t.Fatalf("stale retry: %v", err)
			}
			t.Setenv("CLAUDE_CODE_OAUTH_TOKEN", "synthetic-A")
			if _, err := mgr.ResumeAgentWithMode(ctx, saved.ID); err != nil || len(launcher.drained) != 1 {
				t.Fatalf("recovered retry: %v", err)
			}
		})
	}
}

type switchingClaudeAuth struct {
	fakeAgent
	afterCheck func()
}

func (a switchingClaudeAuth) ValidateLaunchAuth(context.Context, string, map[string]string) (ports.AgentAuthStatus, error) {
	a.afterCheck()
	return ports.AgentAuthStatusAuthorized, nil
}

func TestClaudeRevisionAtTerminalDispatch(t *testing.T) {
	for _, scenario := range []string{"unchanged", "switch", "legacy-logout", "restore"} {
		t.Run(scenario, func(t *testing.T) {
			mgr, st, rt, ws := newManager()
			overrideClaudeManagedSettingsDir(t, t.TempDir())
			t.Setenv("HOME", t.TempDir())
			t.Setenv("CLAUDE_CONFIG_DIR", t.TempDir())
			t.Setenv("CLAUDE_SECURESTORAGE_CONFIG_DIR", t.TempDir())
			t.Setenv("CLAUDE_CODE_OAUTH_TOKEN", "synthetic-A")
			revision := agentcreds.ClaudeLoginRevision(t.Context(), "", nil)
			if revision == "" {
				t.Fatal("missing test revision")
			}
			ws.path = t.TempDir()
			mgr.agents = singleAgent{agent: switchingClaudeAuth{afterCheck: func() {
				switch scenario {
				case "switch", "restore":
					t.Setenv("CLAUDE_CODE_OAUTH_TOKEN", "synthetic-B")
				case "legacy-logout":
					t.Setenv("CLAUDE_CODE_OAUTH_TOKEN", "")
				}
			}}}
			mgr.SetModelCatalog(tuningCatalog{catalog: ports.AgentModelCatalog{ModelLoginRevision: revision, Models: []ports.AgentModelInfo{{ID: "opus", IsDefault: true}, {ID: "sonnet"}}}})
			if scenario == "restore" {
				seedTerminal(st, "mer-1", domain.SessionMetadata{WorkspacePath: ws.path, Branch: "b", AgentSessionID: "agent-x"})
				rec := st.sessions["mer-1"]
				rec.Harness = domain.HarnessClaudeCode
				st.sessions["mer-1"] = rec
				if _, err := mgr.RestoreWithMode(t.Context(), rec.ID); !errors.Is(err, ports.ErrModelLoginChanged) || rt.created != 0 {
					t.Fatalf("switch during restore: created=%d err=%v", rt.created, err)
				}
				return
			}
			if scenario == "legacy-logout" {
				revision = ""
			}
			_, _, _, err := mgr.Spawn(t.Context(), ports.SpawnConfig{
				ProjectID: chatTestProject, Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode,
				RequestedMode: domain.SessionModeTUI, ModelLoginRevision: revision, AgentConfig: ports.AgentConfig{Model: "sonnet"},
			})
			if scenario != "unchanged" {
				if !errors.Is(err, ports.ErrModelLoginChanged) || rt.created != 0 || ws.createCount != 1 {
					t.Fatalf("switch during setup: created=%d err=%v", rt.created, err)
				}
			} else if err != nil || rt.created != 1 {
				t.Fatalf("same login: created=%d err=%v", rt.created, err)
			}
		})
	}
}

func TestPreparedClaudeSameAccountRotation(t *testing.T) {
	for _, scenario := range []string{"stable", "rotate", "legacy", "pending"} {
		t.Run(scenario, func(t *testing.T) {
			ctx := t.Context()
			overrideClaudeManagedSettingsDir(t, t.TempDir())
			t.Setenv("HOME", t.TempDir())
			t.Setenv("CLAUDE_CONFIG_DIR", t.TempDir())
			t.Setenv("CLAUDE_CODE_OAUTH_TOKEN", "synthetic-device")
			m, _, launcher, token := newTaskAgentManager(t)
			var log []string
			accounts := newTransitionAccounts(&log)
			accounts.homeKey = "CLAUDE_CODE_OAUTH_TOKEN"
			accounts.homes["saved"] = "synthetic-A"
			accounts.homes["pending"] = "synthetic-B"
			m.agentAccounts = accounts
			cfg := asyncChatSpawnConfig("")
			cfg.Harness = domain.HarnessClaudeCode
			cfg.AgentAccountID = "saved"
			cfg.AgentConfig.Model = "claude-only-a"
			cfg.ModelLoginRevision = agentcreds.ClaudeLoginRevision(ctx, "", accounts.env("saved"))
			m.SetModelCatalog(tuningCatalog{catalog: ports.AgentModelCatalog{ModelLoginRevision: cfg.ModelLoginRevision, Models: []ports.AgentModelInfo{{ID: cfg.AgentConfig.Model}}}})
			if scenario == "legacy" {
				cfg.ModelLoginRevision = ""
			}
			m.StartTaskAgent(token, cfg)
			if len(launcher.started) != 1 {
				t.Fatalf("no prepared controller: %v", log)
			}
			switch scenario {
			case "rotate", "legacy":
				accounts.homes["saved"] = "synthetic-B"
			case "pending":
				m.setAccountOverride("mer-1", "pending")
			}
			cfg.Prompt, cfg.TaskPreparation = "send", token
			_, _, _, err := m.Spawn(ctx, cfg)
			if scenario == "stable" {
				if err != nil || len(launcher.started) != 1 || len(launcher.queued) != 1 || len(launcher.drained) != 1 {
					t.Fatalf("stable: %v starts=%d queued=%d drained=%d", err, len(launcher.started), len(launcher.queued), len(launcher.drained))
				}
			} else if !errors.Is(err, ports.ErrModelLoginChanged) || len(launcher.queued) != 0 || len(launcher.drained) != 0 {
				t.Fatalf("changed: %v starts=%d queued=%d drained=%d", err, len(launcher.started), len(launcher.queued), len(launcher.drained))
			}
		})
	}
}
