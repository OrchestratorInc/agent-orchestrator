package sessionmanager

import (
	"context"
	"os"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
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
}
