package sessionmanager

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/harnessendpoint"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/agentaccounts"
)

// statefulLauncher is live from a successful start until it is stopped.
type statefulLauncher struct {
	*recordingLauncher
}

func (l statefulLauncher) StartChat(ctx context.Context, cfg ChatStart) (ChatStarted, error) {
	started, err := l.recordingLauncher.StartChat(ctx, cfg)
	l.live = err == nil
	return started, err
}

func (l statefulLauncher) StopChat(ctx context.Context, id domain.SessionID) error {
	l.live = false
	return l.recordingLauncher.StopChat(ctx, id)
}

func newTaskAgentManager(t *testing.T) (*Manager, *fakeStore, *recordingLauncher, domain.TaskPreparationToken) {
	t.Helper()
	launcher := &recordingLauncher{}
	m, st, _ := newChatManager(t, statefulLauncher{launcher})
	m.runBackground = func(work func()) { work() }
	token, err := m.PrepareTaskWorkspace(context.Background(), st.projects[string(chatTestProject)])
	if err != nil {
		t.Fatal(err)
	}
	return m, st, launcher, token
}

func TestSendUsesTheEarlyAgentOnlyWhenItMatches(t *testing.T) {
	early := asyncChatSpawnConfig("")
	for name, tc := range map[string]struct {
		change func(*ports.SpawnConfig)
		starts int
	}{
		"same selection": {func(*ports.SpawnConfig) {}, 1},
		"another agent":  {func(c *ports.SpawnConfig) { c.Harness = domain.HarnessClaudeCode }, 2},
		"another model":  {func(c *ports.SpawnConfig) { c.AgentConfig.Model = "other" }, 2},
		"fast mode":      {func(c *ports.SpawnConfig) { c.FastMode = true }, 2},
	} {
		t.Run(name, func(t *testing.T) {
			m, st, launcher, token := newTaskAgentManager(t)
			m.StartTaskAgent(token, early)
			if len(launcher.started) != 1 || !st.sessions["mer-1"].IsTaskPreparation {
				t.Fatalf("early starts = %d, hidden = %v", len(launcher.started), st.sessions["mer-1"].IsTaskPreparation)
			}
			send := asyncChatSpawnConfig("do the thing")
			send.TaskPreparation = token
			tc.change(&send)
			rec, _, _, err := m.Spawn(context.Background(), send)
			if err != nil {
				t.Fatal(err)
			}
			if rec.ID != "mer-1" || len(launcher.started) != tc.starts || len(launcher.stopped) != tc.starts-1 || len(launcher.queued) != 1 {
				t.Fatalf("session %s, starts %d, stops %d, prompts %d; want mer-1, %d, %d, 1",
					rec.ID, len(launcher.started), len(launcher.stopped), len(launcher.queued), tc.starts, tc.starts-1)
			}
			got := st.sessions["mer-1"]
			if got.Harness != send.Harness || got.ProvisionState != domain.SessionProvisionReady || got.Metadata.Prompt != "do the thing" {
				t.Fatalf("session = %s %s prompt %q", got.Harness, got.ProvisionState, got.Metadata.Prompt)
			}
			if destroyed := m.workspace.(*fakeWorkspace).destroyed; destroyed != 0 {
				t.Fatalf("worktree destroyed %d times", destroyed)
			}
		})
	}
}

func TestTaskAgentFollowsTheSelection(t *testing.T) {
	m, st, launcher, token := newTaskAgentManager(t)
	codex, claude, other := asyncChatSpawnConfig(""), asyncChatSpawnConfig(""), asyncChatSpawnConfig("")
	claude.Harness, other.Harness = domain.HarnessClaudeCode, domain.HarnessOpenCode

	m.StartTaskAgent(token, codex)
	m.StartTaskAgent(token, codex) // unchanged: keeps the running one
	m.StartTaskAgent(token, claude)
	if len(launcher.started) != 2 || len(launcher.stopped) != 1 || launcher.started[1].Harness != domain.HarnessClaudeCode {
		t.Fatalf("starts %d, stops %d", len(launcher.started), len(launcher.stopped))
	}
	m.StartTaskAgent(token, other) // not started early: only stops the last one
	if len(launcher.started) != 2 || launcher.live || st.sessions["mer-1"].Metadata.ControllerGeneration != "" {
		t.Fatalf("starts %d, live %v, generation %q", len(launcher.started), launcher.live, st.sessions["mer-1"].Metadata.ControllerGeneration)
	}

	m.StartTaskAgent(token, codex)
	second, err := m.PrepareTaskWorkspace(context.Background(), st.projects[string(chatTestProject)])
	if err != nil {
		t.Fatal(err)
	}
	m.StartTaskAgent(second, codex) // one at a time: the first page's agent stops
	if first := st.sessions["mer-1"].Metadata.ControllerGeneration; first != "" {
		t.Fatalf("first preparation still has agent %q", first)
	}
	m.StopTaskAgent(second)
	if rec := st.sessions[domain.SessionID(second)]; !rec.IsTaskPreparation || rec.Metadata.ControllerGeneration != "" || launcher.live {
		t.Fatalf("stopped preparation = %+v, live %v", rec, launcher.live)
	}
}

func TestFailedEarlyAgentLeavesTheWorktreeForTheSend(t *testing.T) {
	m, st, launcher, token := newTaskAgentManager(t)
	launcher.startErr = errors.New("not signed in")
	m.StartTaskAgent(token, asyncChatSpawnConfig(""))
	if ws := m.workspace.(*fakeWorkspace); ws.destroyed != 0 || !st.sessions["mer-1"].IsTaskPreparation {
		t.Fatalf("destroyed %d, hidden %v", ws.destroyed, st.sessions["mer-1"].IsTaskPreparation)
	}
	launcher.startErr = nil
	send := asyncChatSpawnConfig("do the thing")
	send.TaskPreparation = token
	if _, _, _, err := m.Spawn(context.Background(), send); err != nil {
		t.Fatal(err)
	}
	if got := st.sessions["mer-1"]; got.ProvisionState != domain.SessionProvisionReady || len(launcher.started) != 2 {
		t.Fatalf("state %s, starts %d", got.ProvisionState, len(launcher.started))
	}
}

func TestProjectSetupStartsTheAgentOnSend(t *testing.T) {
	m, st, launcher, _ := newTaskAgentManager(t)
	project := st.projects[string(chatTestProject)]
	project.Config.Symlinks = []string{".env"}
	token, err := m.PrepareTaskWorkspace(context.Background(), project)
	if err != nil {
		t.Fatal(err)
	}
	m.StartTaskAgent(token, asyncChatSpawnConfig(""))
	if len(launcher.started) != 0 {
		t.Fatal("started an agent before the project's files were in its worktree")
	}
}

func TestSendDoesNotWaitForAStuckEarlyAgent(t *testing.T) {
	m, _, launcher, token := newTaskAgentManager(t)
	entered := make(chan struct{})
	launcher.startErr = context.Canceled
	m.chat = stuckLauncher{statefulLauncher{launcher}, entered}
	early := make(chan struct{})
	m.runBackground = func(work func()) { go func() { work(); close(early) }() }
	m.StartTaskAgent(token, asyncChatSpawnConfig(""))
	<-entered
	m.runBackground = func(work func()) { work() }
	m.chat = statefulLauncher{launcher}
	launcher.startErr = nil

	send := asyncChatSpawnConfig("do the thing")
	send.TaskPreparation = token
	began := time.Now()
	if _, _, _, err := m.Spawn(context.Background(), send); err != nil {
		t.Fatal(err)
	}
	<-early
	if waited := time.Since(began); waited > 5*time.Second || len(launcher.started) != 1 {
		t.Fatalf("send took %s, starts %d", waited, len(launcher.started))
	}
}

// stuckLauncher never finishes starting until it is cancelled.
type stuckLauncher struct {
	statefulLauncher
	entered chan struct{}
}

func (l stuckLauncher) StartChat(ctx context.Context, _ ChatStart) (ChatStarted, error) {
	close(l.entered)
	<-ctx.Done()
	return ChatStarted{}, ctx.Err()
}

func TestStartupStopsALeftoverEarlyAgent(t *testing.T) {
	m, st, launcher, token := newTaskAgentManager(t)
	m.StartTaskAgent(token, asyncChatSpawnConfig(""))
	files := sessionFiles(t, m, domain.SessionID(token))
	m.taskPreparations = map[domain.TaskPreparationToken]*taskPreparation{} // a new daemon
	if err := m.CleanupInterruptedTaskPreparations(context.Background()); err != nil {
		t.Fatal(err)
	}
	if _, ok := st.sessions["mer-1"]; ok || len(launcher.stopped) != 1 {
		t.Fatalf("row kept = %v, stops = %d", ok, len(launcher.stopped))
	}
	assertRemoved(t, files)
}

func TestUnusedPreparationRemovesItsSessionFiles(t *testing.T) {
	m, _, _, token := newTaskAgentManager(t)
	m.StartTaskAgent(token, asyncChatSpawnConfig(""))
	files := sessionFiles(t, m, domain.SessionID(token))
	if err := m.CancelTaskPreparation(context.Background(), token); err != nil {
		t.Fatal(err)
	}
	assertRemoved(t, files)
}

// sessionFiles is what an early start leaves on disk for the session id.
func sessionFiles(t *testing.T, m *Manager, id domain.SessionID) []string {
	t.Helper()
	files := []string{m.systemPromptDir(id), m.artifactDir(id)}
	for _, f := range files {
		if _, err := os.Stat(f); err != nil {
			t.Fatalf("early start made no %s: %v", f, err)
		}
	}
	return files
}

func assertRemoved(t *testing.T, files []string) {
	t.Helper()
	for _, f := range files {
		if _, err := os.Stat(f); !os.IsNotExist(err) {
			t.Fatalf("%s left behind: %v", f, err)
		}
	}
}

// unstoppableLauncher keeps its controller when asked to stop.
type unstoppableLauncher struct{ statefulLauncher }

func (unstoppableLauncher) StopChat(context.Context, domain.SessionID) error {
	return errors.New("controller still running")
}

func TestSendAbortsWhenTheEarlyAgentCannotStop(t *testing.T) {
	m, st, launcher, token := newTaskAgentManager(t)
	m.StartTaskAgent(token, asyncChatSpawnConfig(""))
	m.chat = unstoppableLauncher{statefulLauncher{launcher}}
	send := asyncChatSpawnConfig("do the thing")
	send.TaskPreparation = token
	send.AgentConfig.Model = "other"
	if _, _, _, err := m.Spawn(context.Background(), send); err == nil {
		t.Fatal("send went ahead while the previous agent was still running")
	}
	if len(launcher.queued) != 0 || !st.sessions["mer-1"].IsTaskPreparation {
		t.Fatalf("prompts queued %d, hidden %v", len(launcher.queued), st.sessions["mer-1"].IsTaskPreparation)
	}
	// The retry gets the same preparation, so files staged in its worktree stay.
	m.chat = statefulLauncher{launcher}
	rec, _, _, err := m.Spawn(context.Background(), send)
	if err != nil || rec.ID != "mer-1" || len(launcher.queued) != 1 {
		t.Fatalf("retry = %s, %v; prompts queued %d", rec.ID, err, len(launcher.queued))
	}
}

func TestOtherPreparationsAgentStopsBeforeTheNextStarts(t *testing.T) {
	for range 20 {
		m, st, launcher, first := newTaskAgentManager(t)
		m.StartTaskAgent(first, asyncChatSpawnConfig(""))
		second, err := m.PrepareTaskWorkspace(context.Background(), st.projects[string(chatTestProject)])
		if err != nil {
			t.Fatal(err)
		}
		launcher.beforeStart = func(cfg ChatStart) {
			if cfg.SessionID == domain.SessionID(second) && len(launcher.stopped) == 0 {
				t.Errorf("%s started while %s's agent still ran", second, first)
			}
		}
		m.StartTaskAgent(second, asyncChatSpawnConfig(""))
		if len(launcher.started) != 2 {
			t.Fatalf("starts = %d", len(launcher.started))
		}
	}
}

// chatPermissionDefaults opens Chat with this app-wide permission default.
type chatPermissionDefaults domain.PermissionMode

func (chatPermissionDefaults) DefaultSessionMode(context.Context) domain.SessionMode {
	return domain.SessionModeChat
}

func (d chatPermissionDefaults) DefaultPermissions(context.Context, domain.AgentHarness) domain.PermissionMode {
	return domain.PermissionMode(d)
}

func TestEarlyAgentUsesTheAppPermissionDefault(t *testing.T) {
	m, _, launcher, token := newTaskAgentManager(t)
	m.defaults = chatPermissionDefaults(domain.PermissionModeAcceptEdits)
	m.StartTaskAgent(token, asyncChatSpawnConfig(""))
	send := asyncChatSpawnConfig("do the thing")
	send.TaskPreparation = token
	if _, _, _, err := m.Spawn(context.Background(), send); err != nil {
		t.Fatal(err)
	}
	if len(launcher.started) != 1 || launcher.started[0].Permissions != domain.PermissionModeAcceptEdits {
		t.Fatalf("starts = %d, permissions %q", len(launcher.started), launcher.started[0].Permissions)
	}
}

func TestProjectEnvironmentChangeRestartsTheEarlyAgent(t *testing.T) {
	m, st, launcher, token := newTaskAgentManager(t)
	m.StartTaskAgent(token, asyncChatSpawnConfig(""))
	project := st.projects[string(chatTestProject)]
	project.Config.Env = map[string]string{"API_TOKEN": "rotated"}
	st.projects[string(chatTestProject)] = project
	send := asyncChatSpawnConfig("do the thing")
	send.TaskPreparation = token
	if _, _, _, err := m.Spawn(context.Background(), send); err != nil {
		t.Fatal(err)
	}
	if len(launcher.started) != 2 || launcher.started[1].Env["API_TOKEN"] != "rotated" {
		t.Fatalf("starts = %d", len(launcher.started))
	}
}

// slowBindAccounts holds the bind of one account until released.
type slowBindAccounts struct {
	*transitionAccounts
	slow    string
	release chan struct{}
}

func (a slowBindAccounts) BindSession(ctx context.Context, id domain.SessionID, harness domain.AgentHarness, accountID string) error {
	if accountID == a.slow {
		<-a.release
	}
	return a.transitionAccounts.BindSession(ctx, id, harness, accountID)
}

func TestSendBindsItsAccountAfterTheEarlyStart(t *testing.T) {
	m, _, launcher, token := newTaskAgentManager(t)
	var log []string
	accounts := slowBindAccounts{newTransitionAccounts(&log), "acct-a", make(chan struct{})}
	m.agentAccounts = accounts
	early := asyncChatSpawnConfig("")
	early.AgentAccountID = "acct-a"
	started := make(chan struct{})
	m.runBackground = func(work func()) { go func() { work(); close(started) }() }
	m.StartTaskAgent(token, early)
	send := asyncChatSpawnConfig("do the thing")
	send.TaskPreparation = token
	send.AgentAccountID = "acct-b"
	sent := make(chan error, 1)
	go func() {
		m.runBackground = func(work func()) { work() }
		_, _, _, err := m.Spawn(context.Background(), send)
		sent <- err
	}()
	time.Sleep(50 * time.Millisecond)
	close(accounts.release)
	if err := <-sent; err != nil {
		t.Fatal(err)
	}
	<-started
	if got, _ := accounts.SessionAccountID(context.Background(), "mer-1", domain.HarnessCodex); got != "acct-b" {
		t.Fatalf("session account = %q, want acct-b", got)
	}
	if n := len(launcher.started); n == 1 && launcher.started[0].SessionID == "mer-1" && log[len(log)-1] == "bind:acct-a" {
		t.Fatal("the send used the early agent started on acct-a")
	}
}

func TestStartupStopsAnAgentWithNoSavedGeneration(t *testing.T) {
	m, _, launcher, _ := newTaskAgentManager(t)
	m.taskPreparations = map[domain.TaskPreparationToken]*taskPreparation{} // a new daemon
	if err := m.CleanupInterruptedTaskPreparations(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(launcher.stopped) != 1 || launcher.stopped[0] != "mer-1" {
		t.Fatalf("stopped = %v", launcher.stopped)
	}
}

func TestALaterStopDoesNotSkipTheQueuedOne(t *testing.T) {
	m, st, launcher, first := newTaskAgentManager(t)
	m.StartTaskAgent(first, asyncChatSpawnConfig(""))
	second, err := m.PrepareTaskWorkspace(context.Background(), st.projects[string(chatTestProject)])
	if err != nil {
		t.Fatal(err)
	}
	var jobs []func()
	m.runBackground = func(work func()) { jobs = append(jobs, work) }
	m.StartTaskAgent(second, asyncChatSpawnConfig("")) // stops first, then starts second
	m.StopTaskAgent(first)                             // a newer choice for first
	launcher.beforeStart = func(cfg ChatStart) {
		if cfg.SessionID == domain.SessionID(second) && launcher.live && len(launcher.stopped) == 0 {
			t.Errorf("%s started while %s's agent still ran", second, first)
		}
	}
	for _, job := range jobs {
		job()
	}
	if len(launcher.started) != 2 || len(launcher.stopped) == 0 {
		t.Fatalf("starts %d, stops %d", len(launcher.started), len(launcher.stopped))
	}
}

func TestSetupAddedAfterTheEarlyStartRestartsTheAgent(t *testing.T) {
	m, st, launcher, token := newTaskAgentManager(t)
	m.StartTaskAgent(token, asyncChatSpawnConfig(""))
	project := st.projects[string(chatTestProject)]
	project.Config.Symlinks = []string{".env"}
	st.projects[string(chatTestProject)] = project
	send := asyncChatSpawnConfig("do the thing")
	send.TaskPreparation = token
	if _, _, _, err := m.Spawn(context.Background(), send); err != nil {
		t.Fatal(err)
	}
	if len(launcher.started) != 2 || len(launcher.stopped) != 1 {
		t.Fatalf("starts %d, stops %d; want the early agent replaced", len(launcher.started), len(launcher.stopped))
	}
}

// deafLauncher's start ignores cancellation until released.
type deafLauncher struct {
	statefulLauncher
	entered, release chan struct{}
}

func (l deafLauncher) StartChat(context.Context, ChatStart) (ChatStarted, error) {
	close(l.entered)
	<-l.release
	return ChatStarted{}, errors.New("released")
}

func TestSendWaitForAStuckStartEndsWithItsContext(t *testing.T) {
	m, _, launcher, token := newTaskAgentManager(t)
	deaf := deafLauncher{statefulLauncher{launcher}, make(chan struct{}), make(chan struct{})}
	defer close(deaf.release)
	m.chat = deaf
	m.runBackground = func(work func()) { go work() }
	m.StartTaskAgent(token, asyncChatSpawnConfig(""))
	<-deaf.entered
	send := asyncChatSpawnConfig("do the thing")
	send.TaskPreparation = token
	ctx, cancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
	defer cancel()
	began := time.Now()
	if _, _, _, err := m.Spawn(ctx, send); err == nil {
		t.Fatal("send went ahead while the early start was stuck")
	}
	if waited := time.Since(began); waited > 3*time.Second {
		t.Fatalf("send waited %s past its deadline", waited)
	}
	if m.claimTaskPreparation(token, chatTestProject) == nil {
		t.Fatal("the preparation was not kept for a retry")
	}
}

func TestEarlyAgentHitReusesSystemPromptFileWithoutRewriting(t *testing.T) {
	m, _, launcher, token := newTaskAgentManager(t)
	m.StartTaskAgent(token, asyncChatSpawnConfig(""))
	if len(launcher.started) != 1 {
		t.Fatalf("early start = %+v", launcher.started)
	}
	prep := m.taskPreparations[token]
	if prep == nil || prep.systemPromptFile == "" {
		t.Fatalf("prepared systemPromptFile missing: %+v", prep)
	}
	promptFile := prep.systemPromptFile
	oldTime := time.Date(2020, 1, 2, 3, 4, 5, 0, time.UTC)
	if err := os.Chtimes(promptFile, oldTime, oldTime); err != nil {
		t.Fatalf("chtimes: %v", err)
	}

	send := asyncChatSpawnConfig("do the thing")
	send.TaskPreparation = token
	if _, _, _, err := m.Spawn(context.Background(), send); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(promptFile)
	if err != nil {
		t.Fatalf("stat prompt file: %v", err)
	}
	if !info.ModTime().Equal(oldTime) {
		t.Fatalf("prompt file modtime = %v, want %v (file was rewritten on early-agent hit)", info.ModTime(), oldTime)
	}
}

type switchingDefaultAccounts struct {
	*transitionAccounts
	defaultID string
}

func (a *switchingDefaultAccounts) BindSession(ctx context.Context, id domain.SessionID, harness domain.AgentHarness, accountID string) error {
	if accountID == "" {
		accountID = a.defaultID
	}
	return a.transitionAccounts.BindSession(ctx, id, harness, accountID)
}

type signOutAccounts struct {
	*transitionAccounts
	signedOut string
}

func (a *signOutAccounts) BindSession(ctx context.Context, id domain.SessionID, harness domain.AgentHarness, accountID string) error {
	if accountID != "" && accountID == a.signedOut {
		return ports.ErrAgentAccountSignedOut
	}
	return a.transitionAccounts.BindSession(ctx, id, harness, accountID)
}

type trackedDefaultAccounts struct {
	*switchingDefaultAccounts
	rev            uint64
	sessionIDCalls int
}

func (a *trackedDefaultAccounts) DefaultAccountRevision(domain.AgentHarness) uint64 {
	return a.rev
}

func (a *trackedDefaultAccounts) SessionAccountID(ctx context.Context, id domain.SessionID, harness domain.AgentHarness) (string, error) {
	a.sessionIDCalls++
	return a.switchingDefaultAccounts.SessionAccountID(ctx, id, harness)
}

func TestEarlyAgentAccountBindingValidatesExplicitAndRechecksDefault(t *testing.T) {
	t.Run("explicit matching account validates on send and reuses early agent", func(t *testing.T) {
		m, _, launcher, token := newTaskAgentManager(t)
		var log []string
		m.agentAccounts = newTransitionAccounts(&log)
		early := asyncChatSpawnConfig("")
		early.AgentAccountID = "acct-b"
		m.StartTaskAgent(token, early)
		send := asyncChatSpawnConfig("do the thing")
		send.TaskPreparation = token
		send.AgentAccountID = "acct-b"
		if _, _, _, err := m.Spawn(context.Background(), send); err != nil {
			t.Fatal(err)
		}
		if len(log) != 2 || log[0] != "bind:acct-b" || log[1] != "bind:acct-b" || len(launcher.started) != 1 {
			t.Fatalf("binds = %v, starts = %d; want send-time validation and early-agent reuse", log, len(launcher.started))
		}
	})

	t.Run("signed-out explicit matching account is refused on send", func(t *testing.T) {
		m, _, _, token := newTaskAgentManager(t)
		var log []string
		accounts := &signOutAccounts{transitionAccounts: newTransitionAccounts(&log)}
		m.agentAccounts = accounts
		early := asyncChatSpawnConfig("")
		early.AgentAccountID = "acct-b"
		m.StartTaskAgent(token, early)
		accounts.signedOut = "acct-b"
		send := asyncChatSpawnConfig("do the thing")
		send.TaskPreparation = token
		send.AgentAccountID = "acct-b"
		_, _, _, err := m.Spawn(context.Background(), send)
		if !errors.Is(err, ports.ErrAgentAccountSignedOut) {
			t.Fatalf("Spawn err = %v, want ErrAgentAccountSignedOut", err)
		}
	})

	t.Run("default send still rechecks live default account without revision tracker", func(t *testing.T) {
		m, _, launcher, token := newTaskAgentManager(t)
		var log []string
		accounts := &switchingDefaultAccounts{transitionAccounts: newTransitionAccounts(&log), defaultID: "device-claude"}
		m.agentAccounts = accounts
		m.StartTaskAgent(token, asyncChatSpawnConfig(""))
		accounts.defaultID = "acct-b"
		send := asyncChatSpawnConfig("do the thing")
		send.TaskPreparation = token
		if _, _, _, err := m.Spawn(context.Background(), send); err != nil {
			t.Fatal(err)
		}
		if len(log) != 2 || log[0] != "bind:device-claude" || log[1] != "bind:acct-b" || len(launcher.started) != 2 {
			t.Fatalf("binds = %v, starts = %d; want rebind to acct-b and agent restart", log, len(launcher.started))
		}
	})

	t.Run("unchanged tracked default account skips bind and lookup on send", func(t *testing.T) {
		m, _, launcher, token := newTaskAgentManager(t)
		var log []string
		accounts := &trackedDefaultAccounts{
			switchingDefaultAccounts: &switchingDefaultAccounts{transitionAccounts: newTransitionAccounts(&log), defaultID: "device-claude"},
			rev:                      1,
		}
		m.agentAccounts = accounts
		m.StartTaskAgent(token, asyncChatSpawnConfig(""))
		lookupsAfterEarly := accounts.sessionIDCalls
		send := asyncChatSpawnConfig("do the thing")
		send.TaskPreparation = token
		if _, _, _, err := m.Spawn(context.Background(), send); err != nil {
			t.Fatal(err)
		}
		if len(log) != 1 || log[0] != "bind:device-claude" || len(launcher.started) != 1 || accounts.sessionIDCalls != lookupsAfterEarly {
			t.Fatalf("binds = %v, starts = %d, lookups = %d (was %d); want skip on unchanged default",
				log, len(launcher.started), accounts.sessionIDCalls, lookupsAfterEarly)
		}
	})

	t.Run("changed tracked default account rebinds and restarts early agent", func(t *testing.T) {
		m, _, launcher, token := newTaskAgentManager(t)
		var log []string
		accounts := &trackedDefaultAccounts{
			switchingDefaultAccounts: &switchingDefaultAccounts{transitionAccounts: newTransitionAccounts(&log), defaultID: "device-claude"},
			rev:                      1,
		}
		m.agentAccounts = accounts
		m.StartTaskAgent(token, asyncChatSpawnConfig(""))
		accounts.defaultID = "acct-b"
		accounts.rev++
		send := asyncChatSpawnConfig("do the thing")
		send.TaskPreparation = token
		if _, _, _, err := m.Spawn(context.Background(), send); err != nil {
			t.Fatal(err)
		}
		if len(log) != 2 || log[0] != "bind:device-claude" || log[1] != "bind:acct-b" || len(launcher.started) != 2 {
			t.Fatalf("binds = %v, starts = %d; want rebind and restart after default change", log, len(launcher.started))
		}
	})

	t.Run("explicit non-default selection after default early start always binds", func(t *testing.T) {
		m, _, launcher, token := newTaskAgentManager(t)
		var log []string
		accounts := &trackedDefaultAccounts{
			switchingDefaultAccounts: &switchingDefaultAccounts{transitionAccounts: newTransitionAccounts(&log), defaultID: "device-claude"},
			rev:                      1,
		}
		m.agentAccounts = accounts
		m.StartTaskAgent(token, asyncChatSpawnConfig(""))
		send := asyncChatSpawnConfig("do the thing")
		send.TaskPreparation = token
		send.AgentAccountID = "acct-b"
		if _, _, _, err := m.Spawn(context.Background(), send); err != nil {
			t.Fatal(err)
		}
		if len(log) != 2 || log[0] != "bind:device-claude" || log[1] != "bind:acct-b" || len(launcher.started) != 2 {
			t.Fatalf("binds = %v, starts = %d; want bind to explicit acct-b and agent restart", log, len(launcher.started))
		}
	})
}

type earlyFastPathWriteStore struct {
	*fakeStore
	workspaceWrites    int
	artifactWrites     int
	updateWrites       int
	branchNamingWrites []bool
	stepWrites         [][]domain.SessionProvisionStep
}

func (s *earlyFastPathWriteStore) SetSessionProvisionedWorkspace(ctx context.Context, id domain.SessionID, branch, workspacePath, workspaceRepoPath string, now time.Time) (bool, error) {
	s.workspaceWrites++
	return s.fakeStore.SetSessionProvisionedWorkspace(ctx, id, branch, workspacePath, workspaceRepoPath, now)
}

func (s *earlyFastPathWriteStore) UpdateSessionArtifactOutput(ctx context.Context, id domain.SessionID, artifactDir string, outputType domain.SessionOutputType) (bool, error) {
	s.artifactWrites++
	return s.fakeStore.UpdateSessionArtifactOutput(ctx, id, artifactDir, outputType)
}

func (s *earlyFastPathWriteStore) UpdateSession(ctx context.Context, rec domain.SessionRecord) error {
	s.updateWrites++
	return s.fakeStore.UpdateSession(ctx, rec)
}

func (s *earlyFastPathWriteStore) SetSessionBranchNaming(ctx context.Context, id domain.SessionID, naming bool) error {
	s.branchNamingWrites = append(s.branchNamingWrites, naming)
	return s.fakeStore.SetSessionBranchNaming(ctx, id, naming)
}

func (s *earlyFastPathWriteStore) SetSessionProvisionSteps(ctx context.Context, id domain.SessionID, steps []domain.SessionProvisionStep, now time.Time) error {
	s.stepWrites = append(s.stepWrites, append([]domain.SessionProvisionStep(nil), steps...))
	return s.fakeStore.SetSessionProvisionSteps(ctx, id, steps, now)
}

func TestEarlyAgentWarmFastPathTrimsSpawnStoreWrites(t *testing.T) {
	t.Run("success coalesces promote writes and publishes completed steps once", func(t *testing.T) {
		m, st, _, token := newTaskAgentManager(t)
		m.StartTaskAgent(token, asyncChatSpawnConfig(""))
		recorder := &earlyFastPathWriteStore{fakeStore: st}
		m.store = recorder
		send := asyncChatSpawnConfig("do the thing")
		send.TaskPreparation = token
		send.NameFromPrompt = true
		rec, _, _, err := m.Spawn(context.Background(), send)
		if err != nil {
			t.Fatal(err)
		}
		if recorder.workspaceWrites != 0 || recorder.artifactWrites != 0 || recorder.updateWrites != 0 {
			t.Fatalf("redundant writes: workspace=%d artifact=%d update=%d, want all 0",
				recorder.workspaceWrites, recorder.artifactWrites, recorder.updateWrites)
		}
		if len(recorder.branchNamingWrites) != 1 || recorder.branchNamingWrites[0] {
			t.Fatalf("SetSessionBranchNaming writes = %v, want only [false] settle write", recorder.branchNamingWrites)
		}
		if len(st.promotedRows) != 1 || !st.promotedRows[0].BranchNaming || st.promotedRows[0].Metadata.Prompt != "do the thing" || st.promotedRows[0].Metadata.ArtifactDir == "" {
			t.Fatalf("promoted row = %+v, want coalesced branchNaming, prompt, artifactDir", st.promotedRows)
		}
		if len(recorder.stepWrites) != 1 {
			t.Fatalf("SetSessionProvisionSteps writes = %d, want 1", len(recorder.stepWrites))
		}
		for _, step := range recorder.stepWrites[0] {
			if step.Status != domain.SessionProvisionStepDone || step.StartedAt == nil || step.EndedAt == nil {
				t.Fatalf("final step %q = %+v, want done with timestamps", step.ID, step)
			}
		}
		if st.sessions[rec.ID].ProvisionState != domain.SessionProvisionReady {
			t.Fatalf("provision state = %q, want ready", st.sessions[rec.ID].ProvisionState)
		}
	})

	t.Run("drain failure flushes running agent step before failing", func(t *testing.T) {
		m, st, launcher, token := newTaskAgentManager(t)
		m.StartTaskAgent(token, asyncChatSpawnConfig(""))
		launcher.drainErr = errors.New("drain failed")
		recorder := &earlyFastPathWriteStore{fakeStore: st}
		m.store = recorder
		send := asyncChatSpawnConfig("do the thing")
		send.TaskPreparation = token
		rec, _, _, err := m.Spawn(context.Background(), send)
		if err != nil {
			t.Fatal(err)
		}
		stored := st.sessions[rec.ID]
		if stored.ProvisionState != domain.SessionProvisionFailed {
			t.Fatalf("provision state = %q, want failed", stored.ProvisionState)
		}
		if got := runningProvisionStep(stored.ProvisionSteps); got != domain.SessionProvisionStepAgent {
			t.Fatalf("running step = %q, want agent (%+v)", got, stored.ProvisionSteps)
		}
	})
}

type memAgentAccountStore struct {
	mu       sync.Mutex
	accounts []domain.AgentAccount
	defaults map[domain.AgentAccountProvider]string
	bindings map[domain.SessionID]string
}

func (s *memAgentAccountStore) ListAgentAccounts(context.Context) ([]domain.AgentAccount, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return slices.Clone(s.accounts), nil
}

func (s *memAgentAccountStore) CreateAgentAccount(_ context.Context, account domain.AgentAccount) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.accounts = append(s.accounts, account)
	return nil
}

func (*memAgentAccountStore) UpdateAgentAccountKeyHint(context.Context, string, string) error {
	return nil
}

func (*memAgentAccountStore) UpdateAgentAccountIdentity(context.Context, string, string, string) error {
	return nil
}

func (*memAgentAccountStore) ListDeviceAgentAccountIdentities(context.Context) (map[string]domain.AgentAccountLabel, error) {
	return map[string]domain.AgentAccountLabel{}, nil
}

func (*memAgentAccountStore) SetDeviceAgentAccountIdentity(context.Context, string, string, string) error {
	return nil
}

func (*memAgentAccountStore) DeleteAgentAccount(context.Context, string) error { return nil }

func (s *memAgentAccountStore) GetAgentAccountDefault(_ context.Context, p domain.AgentAccountProvider) (string, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	id, ok := s.defaults[p]
	return id, ok, nil
}

func (s *memAgentAccountStore) SetAgentAccountDefault(_ context.Context, p domain.AgentAccountProvider, id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.defaults == nil {
		s.defaults = map[domain.AgentAccountProvider]string{}
	}
	s.defaults[p] = id
	return nil
}

func (s *memAgentAccountStore) BindSessionAgentAccount(_ context.Context, id domain.SessionID, _ domain.AgentAccountProvider, accountID string, _ time.Time) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.bindings == nil {
		s.bindings = map[domain.SessionID]string{}
	}
	s.bindings[id] = accountID
	return nil
}

func (s *memAgentAccountStore) GetSessionAgentAccount(_ context.Context, id domain.SessionID, _ domain.AgentAccountProvider) (string, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	accountID, ok := s.bindings[id]
	return accountID, ok, nil
}

func (*memAgentAccountStore) RunningAgentAccounts(context.Context) (map[string]bool, error) {
	return map[string]bool{}, nil
}

func (*memAgentAccountStore) AgentAccountUsageSince(context.Context, time.Time) ([]domain.AgentAccountUsage, error) {
	return nil, nil
}

type stubClaudeAccountProvider struct {
	signedInAs map[string]string
}

func (*stubClaudeAccountProvider) Provider() domain.AgentAccountProvider {
	return domain.AgentAccountProviderClaude
}

func (p *stubClaudeAccountProvider) Identity(_ context.Context, home string) (domain.AgentAccountIdentityCheck, error) {
	email, ok := p.signedInAs[home]
	return domain.AgentAccountIdentityCheck{SignedIn: ok, LoggedIn: ok, Email: email}, nil
}

func (*stubClaudeAccountProvider) Limits(context.Context, string) (domain.AgentAccountLimits, error) {
	return domain.AgentAccountLimits{}, nil
}

func (*stubClaudeAccountProvider) LoginArgv(context.Context) ([]string, error) {
	return []string{"claude"}, nil
}

func (*stubClaudeAccountProvider) Logout(context.Context, string) error { return nil }
func (*stubClaudeAccountProvider) Prepare(string) error                 { return nil }

func (*stubClaudeAccountProvider) LaunchEnv(home string) map[string]string {
	if home == "" {
		return nil
	}
	return map[string]string{"CLAUDE_CONFIG_DIR": home}
}

func TestEarlyAgentInvalidatesWhenCustomEndpointChanges(t *testing.T) {
	setupClaudeAccounts := func(t *testing.T, dataDir string, signedIn func(bHome string) map[string]string) (*agentaccounts.Service, string) {
		t.Helper()
		ctx := context.Background()
		acctStore := &memAgentAccountStore{}
		root := t.TempDir()
		bHome := filepath.Join(root, "claude", "acct-b")
		if err := os.MkdirAll(bHome, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := acctStore.CreateAgentAccount(ctx, domain.AgentAccount{
			ID: "acct-b", Provider: domain.AgentAccountProviderClaude, Home: bHome, Email: "b@example.com", CreatedAt: time.Now().UTC(),
		}); err != nil {
			t.Fatal(err)
		}
		provider := &stubClaudeAccountProvider{signedInAs: signedIn(bHome)}
		accounts := agentaccounts.New(acctStore, []ports.AgentAccountProviderCLI{provider}, root, nil, nil)
		accounts.SetCustomEndpoint(func(p domain.AgentAccountProvider) bool {
			if p != domain.AgentAccountProviderClaude {
				return false
			}
			configured, err := harnessendpoint.ForDataDir(dataDir).Configured(string(domain.HarnessClaudeCode))
			return err == nil && configured
		})
		if _, err := accounts.List(ctx, true); err != nil {
			t.Fatal(err)
		}
		return accounts, bHome
	}

	claudeCatalog := tuningCatalog{catalog: ports.AgentModelCatalog{Models: []ports.AgentModelInfo{
		{ID: "sonnet", Efforts: []string{"high"}},
	}}}

	t.Run("unusable default falls back then custom endpoint switches back to default", func(t *testing.T) {
		ctx := context.Background()
		m, _, launcher, token := newTaskAgentManager(t)
		m.modelCatalog = claudeCatalog
		accounts, bHome := setupClaudeAccounts(t, m.dataDir, func(bHome string) map[string]string {
			return map[string]string{bHome: "b@example.com"}
		})
		m.agentAccounts = accounts
		revBefore := accounts.DefaultAccountRevision(domain.HarnessClaudeCode)

		early := asyncChatSpawnConfig("")
		early.Harness = domain.HarnessClaudeCode
		early.AgentConfig.Model = "sonnet"
		early.AgentConfig.Effort = "high"
		m.StartTaskAgent(token, early)
		if len(launcher.started) != 1 {
			t.Fatalf("early starts = %d, want 1", len(launcher.started))
		}
		if got, err := accounts.SessionAccountID(ctx, "mer-1", domain.HarnessClaudeCode); err != nil || got != "acct-b" {
			t.Fatalf("prepared account = %q (err=%v), want fallback acct-b", got, err)
		}
		if launcher.started[0].Env["ANTHROPIC_BASE_URL"] != "" || launcher.started[0].Env["CLAUDE_CONFIG_DIR"] != bHome {
			t.Fatalf("early env = %v, want native fallback acct-b", launcher.started[0].Env)
		}

		if _, err := harnessendpoint.ForDataDir(m.dataDir).Save(string(domain.HarnessClaudeCode), harnessendpoint.Input{
			BaseURL: "https://gateway.example.com",
			APIKey:  "sk-endpoint",
		}, time.Now()); err != nil {
			t.Fatal(err)
		}

		send := asyncChatSpawnConfig("do the thing")
		send.TaskPreparation = token
		send.Harness = domain.HarnessClaudeCode
		send.AgentConfig.Model = "sonnet"
		send.AgentConfig.Effort = "high"
		if _, _, _, err := m.Spawn(ctx, send); err != nil {
			t.Fatal(err)
		}
		if got, err := accounts.SessionAccountID(ctx, "mer-1", domain.HarnessClaudeCode); err != nil || got != "device-claude" {
			t.Fatalf("send account = %q (err=%v), want default device-claude", got, err)
		}
		if revAfter := accounts.DefaultAccountRevision(domain.HarnessClaudeCode); revAfter <= revBefore {
			t.Fatalf("DefaultAccountRevision after custom endpoint = %d, want > %d", revAfter, revBefore)
		}
		if len(launcher.started) != 2 || len(launcher.stopped) != 1 {
			t.Fatalf("starts = %d, stops = %d; want fallback process stopped and gateway process started", len(launcher.started), len(launcher.stopped))
		}
		if got := launcher.started[1].Env; got["ANTHROPIC_BASE_URL"] != "https://gateway.example.com" || got["ANTHROPIC_AUTH_TOKEN"] != "sk-endpoint" || got["CLAUDE_CONFIG_DIR"] != "" {
			t.Fatalf("send env = %v, want gateway env on default account", got)
		}
	})

	t.Run("usable default restarts early agent when custom endpoint is enabled", func(t *testing.T) {
		ctx := context.Background()
		m, _, launcher, token := newTaskAgentManager(t)
		m.modelCatalog = claudeCatalog
		accounts, _ := setupClaudeAccounts(t, m.dataDir, func(string) map[string]string {
			return map[string]string{"": "a@example.com"}
		})
		m.agentAccounts = accounts

		early := asyncChatSpawnConfig("")
		early.Harness = domain.HarnessClaudeCode
		early.AgentConfig.Model = "sonnet"
		early.AgentConfig.Effort = "high"
		m.StartTaskAgent(token, early)
		if len(launcher.started) != 1 {
			t.Fatalf("early starts = %d, want 1", len(launcher.started))
		}

		if _, err := harnessendpoint.ForDataDir(m.dataDir).Save(string(domain.HarnessClaudeCode), harnessendpoint.Input{
			BaseURL: "https://gateway.example.com",
			APIKey:  "sk-endpoint",
		}, time.Now()); err != nil {
			t.Fatal(err)
		}

		send := asyncChatSpawnConfig("do the thing")
		send.TaskPreparation = token
		send.Harness = domain.HarnessClaudeCode
		send.AgentConfig.Model = "sonnet"
		send.AgentConfig.Effort = "high"
		if _, _, _, err := m.Spawn(ctx, send); err != nil {
			t.Fatal(err)
		}
		if len(launcher.started) != 2 || len(launcher.stopped) != 1 {
			t.Fatalf("starts = %d, stops = %d; want native process restarted on gateway", len(launcher.started), len(launcher.stopped))
		}
		if got := launcher.started[1].Env; got["ANTHROPIC_BASE_URL"] != "https://gateway.example.com" || got["ANTHROPIC_AUTH_TOKEN"] != "sk-endpoint" {
			t.Fatalf("send env = %v, want gateway env", got)
		}
	})
}

func TestPreparedAgentFollowsSavedDefaultsThroughSend(t *testing.T) {
	for _, changed := range []bool{false, true} {
		m, st, launcher, token := newTaskAgentManager(t)
		saved := map[domain.AgentHarness]domain.HarnessDefault{
			domain.HarnessCodex: {DefaultModel: "custom", DefaultEffort: "high"},
		}
		m.defaults = savedDefaultsFake{harness: saved}
		m.StartTaskAgent(token, asyncChatSpawnConfig(""))
		if len(launcher.started) != 1 || launcher.started[0].Model != "custom" || launcher.started[0].Effort != "high" {
			t.Fatal("prepared agent missed the saved model or effort")
		}
		starts, effort := 1, "high"
		if changed {
			saved[domain.HarnessCodex] = domain.HarnessDefault{DefaultModel: "custom", DefaultEffort: "low"}
			starts, effort = 2, "low"
		}
		send := asyncChatSpawnConfig("continue")
		send.TaskPreparation = token
		rec, _, _, err := m.Spawn(t.Context(), send)
		if err != nil {
			t.Fatal(err)
		}
		if len(launcher.started) != starts || launcher.started[starts-1].Effort != effort || st.sessions[rec.ID].Metadata.Effort != effort {
			t.Fatalf("changed=%t: starts %d, saved effort %q", changed, len(launcher.started), st.sessions[rec.ID].Metadata.Effort)
		}
	}
}

func TestPreparedAgentNeverSubstitutesAnUnavailableAccount(t *testing.T) {
	m, _, launcher, token := newTaskAgentManager(t)
	cfg := asyncChatSpawnConfig("")
	cfg.AgentAccountID = "work"
	m.StartTaskAgent(token, cfg)
	if len(launcher.started) != 0 {
		t.Fatal("started the default agent without an account resolver")
	}
	accounts := newTransitionAccounts(new([]string))
	accounts.homeKey = "CODEX_HOME"
	m.agentAccounts = accounts
	cfg.AgentAccountID = "acct-b"
	m.StartTaskAgent(token, cfg)
	if len(launcher.started) != 1 || launcher.started[0].Env["CODEX_HOME"] != "/accounts/b" {
		t.Fatal("prepared agent did not recover on the selected account")
	}
}

func TestExplicitLaunchResetSurvivesPromotion(t *testing.T) {
	for _, prepared := range []bool{false, true} {
		for _, reset := range []bool{false, true} {
			m, st, _, token := newTaskAgentManager(t)
			project := st.projects[string(chatTestProject)]
			project.Config.Worker = domain.RoleOverride{Harness: domain.HarnessCodex, AgentConfig: domain.AgentConfig{Effort: "high"}}
			st.projects[string(chatTestProject)] = project
			cfg := asyncChatSpawnConfig("continue")
			cfg.EffortOverride = reset
			if prepared {
				cfg.TaskPreparation = token
			}
			rec, _, _, err := m.Spawn(t.Context(), cfg)
			if err != nil {
				t.Fatal(err)
			}
			got := st.sessions[rec.ID]
			if reset {
				if got.Metadata.Effort != "" || got.MoveEffortOverride == nil || !*got.MoveEffortOverride {
					t.Fatalf("prepared=%v lost explicit reset: effort=%q override=%v", prepared, got.Metadata.Effort, got.MoveEffortOverride)
				}
			} else if got.Metadata.Effort != "high" || got.MoveEffortOverride != nil {
				t.Fatalf("prepared=%v changed role default: effort=%q override=%v", prepared, got.Metadata.Effort, got.MoveEffortOverride)
			}
		}
	}
}
