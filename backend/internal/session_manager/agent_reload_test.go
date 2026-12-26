package sessionmanager

import (
	"context"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

type reloadingLauncher struct {
	*recordingLauncher
	mu      sync.Mutex
	reloads int
	busyFor int
	cannot  bool
	notes   chan string
}

func (l *reloadingLauncher) CanReloadChat(domain.SessionID) bool { return !l.cannot }

func (l *reloadingLauncher) ReloadChat(context.Context, domain.SessionID, func(map[string]string, string) ([]ports.ChatMCPServerConfig, bool)) (ports.ChatReloadResult, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.reloads++
	if l.reloads <= l.busyFor {
		return ports.ChatReloadResult{}, nil
	}
	return ports.ChatReloadResult{Done: true, DroppedEffort: "medium"}, nil
}

func (l *reloadingLauncher) RelaySessionChatTurn(_ context.Context, _ domain.SessionID, text, _ string, _ ports.MessageDeliveryOptions) (string, error) {
	l.notes <- text
	return "turn-note", nil
}

type refreshingCatalog struct {
	refreshed chan bool
	release   chan struct{}
}

func (c *refreshingCatalog) Models(_ context.Context, _, _ string, refresh bool) (ports.AgentModelCatalog, error) {
	c.refreshed <- refresh
	<-c.release
	return ports.AgentModelCatalog{}, nil
}

func newReloadManager(t *testing.T, launcher *reloadingLauncher) (*Manager, domain.SessionRecord) {
	t.Helper()
	mgr, st, _ := newChatManager(t, launcher)
	rec, _, _, err := mgr.Spawn(context.Background(), ports.SpawnConfig{
		ProjectID: chatTestProject, Kind: domain.KindWorker, Harness: domain.HarnessCodex,
		Prompt: "initial brief", RequestedMode: domain.SessionModeChat,
	})
	if err != nil {
		t.Fatalf("Spawn: %v", err)
	}
	rec = st.sessions[rec.ID]
	rec.Activity = domain.Activity{State: domain.ActivityActive, LastActivityAt: time.Now()}
	st.sessions[rec.ID] = rec
	return mgr, rec
}

// An agent that asks for its own reload is in the middle of a turn: nothing
// may stop it until that turn ends.
func TestAgentReloadWaitsForTheTurnToEnd(t *testing.T) {
	launcher := &reloadingLauncher{recordingLauncher: &recordingLauncher{}, notes: make(chan string, 1)}
	mgr, rec := newReloadManager(t, launcher)
	ctx := context.Background()

	if _, done, err := mgr.tryAgentReload(ctx, rec.ID, &reloadCatalog{}); err != nil || done || launcher.reloads != 0 {
		t.Fatalf("reload during a turn: done=%v err=%v reloads=%d; want no attempt", done, err, launcher.reloads)
	}
	rec.Activity.State = domain.ActivityIdle
	mgr.store.(*fakeStore).sessions[rec.ID] = rec
	note, done, err := mgr.tryAgentReload(ctx, rec.ID, &reloadCatalog{})
	if err != nil || !done || launcher.reloads != 1 {
		t.Fatalf("reload after the turn: done=%v err=%v reloads=%d", done, err, launcher.reloads)
	}
	if !strings.Contains(note, "restarted on this conversation") || !strings.Contains(note, `"medium"`) {
		t.Fatalf("note = %q, want the restart and the dropped effort named", note)
	}
}

// The catalog is refreshed first, a busy agent is retried until it is done,
// the note is delivered once, and a second request while one waits is not
// scheduled twice.
func TestReloadAgentRefreshesTheCatalogAndDeliversOneNote(t *testing.T) {
	defer func(poll time.Duration) { agentReloadPoll = poll }(agentReloadPoll)
	agentReloadPoll = 5 * time.Millisecond
	launcher := &reloadingLauncher{recordingLauncher: &recordingLauncher{}, busyFor: 2, notes: make(chan string, 4)}
	mgr, rec := newReloadManager(t, launcher)
	rec.Activity.State = domain.ActivityIdle
	mgr.store.(*fakeStore).sessions[rec.ID] = rec
	catalog := &refreshingCatalog{refreshed: make(chan bool, 1), release: make(chan struct{})}
	mgr.modelCatalog = catalog
	ctx := context.Background()
	var releaseOnce sync.Once
	release := func() { releaseOnce.Do(func() { close(catalog.release) }) }
	t.Cleanup(func() {
		release()
		joinCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = mgr.WaitAgentSwitchWorkers(joinCtx)
	})

	if pending, err := mgr.ReloadAgent(ctx, rec.ID); err != nil || pending {
		t.Fatalf("ReloadAgent = %v, %v", pending, err)
	}
	select {
	case refresh := <-catalog.refreshed:
		if !refresh {
			t.Fatal("the model catalog was read from cache, want a refresh")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the model catalog was not rediscovered")
	}
	if pending, err := mgr.ReloadAgent(ctx, rec.ID); err != nil || !pending {
		t.Fatalf("second ReloadAgent = %v, %v; want already pending", pending, err)
	}
	release()
	select {
	case note := <-launcher.notes:
		if !strings.Contains(note, "Orchestrator reloaded this agent") {
			t.Fatalf("note = %q", note)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("no note after the reload")
	}
	if err := mgr.WaitAgentSwitchWorkers(ctx); err != nil {
		t.Fatal(err)
	}
	if launcher.reloads != 3 || len(launcher.notes) != 0 {
		t.Fatalf("reload attempts = %d, extra notes = %d; want 3 attempts and one note", launcher.reloads, len(launcher.notes))
	}
}

func TestReloadAgentRefusesWhatCannotReload(t *testing.T) {
	ctx := context.Background()
	launcher := &reloadingLauncher{recordingLauncher: &recordingLauncher{}, cannot: true}
	mgr, rec := newReloadManager(t, launcher)
	if _, err := mgr.ReloadAgent(ctx, rec.ID); !errors.Is(err, ErrReloadUnsupported) {
		t.Fatalf("unsupported chat: err = %v, want ErrReloadUnsupported", err)
	}
	launcher.cannot = false
	rec.Activity.State = domain.ActivityExited
	mgr.store.(*fakeStore).sessions[rec.ID] = rec
	if _, err := mgr.ReloadAgent(ctx, rec.ID); !errors.Is(err, ErrAgentExited) {
		t.Fatalf("exited agent: err = %v, want ErrAgentExited", err)
	}
}

type commandsRuntime struct {
	*transitionRuntime
	commands int
}

func (r *commandsRuntime) RunningWorkloadCommands(context.Context, ports.RuntimeHandle, ports.SupervisedProcessRef) (int, error) {
	return r.commands, nil
}

// A terminal restart would lose a draft typed over a direct tmux attach, which
// no input timestamp records, and stop a command the agent left running. Only
// an empty composer with nothing running lets the reload go ahead.
func TestTerminalReloadWaitsForADraftAndRunningCommands(t *testing.T) {
	for _, tc := range []struct {
		name     string
		screen   string
		commands int
		busy     bool
	}{
		{"draft in the composer", draftTerminalOutput, 0, true},
		{"command still running", idleTerminalOutput, 1, true},
		{"empty composer, nothing running", idleTerminalOutput, 0, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			m, rt, _ := draftProbeManager(transitionSurfaceAgent{}, tc.screen)
			m.runtime = &commandsRuntime{transitionRuntime: rt, commands: tc.commands}
			if got := m.terminalBusyForReload(context.Background(), draftProbeRecord(domain.ActivityIdle)); got != tc.busy {
				t.Fatalf("busy = %v, want %v", got, tc.busy)
			}
		})
	}
}
