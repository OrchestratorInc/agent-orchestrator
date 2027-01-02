package sessionmanager

import (
	"context"
	"os"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

func TestStopAgentsForQuitPreservesResumableSession(t *testing.T) {
	for _, state := range []domain.ActivityState{domain.ActivityIdle, domain.ActivityExited} {
		t.Run(string(state), func(t *testing.T) {
			manager, store, runtime, workspace := newManager()
			store.sessions["mer-1"] = domain.SessionRecord{
				ID: "mer-1", ProjectID: "mer", Kind: domain.KindWorker, Harness: domain.HarnessCodex,
				Activity: domain.Activity{State: state},
				Metadata: domain.SessionMetadata{
					WorkspacePath: "/ws/mer-1", Branch: "ao/mer-1", RuntimeHandleID: "pane-mer-1",
					RuntimeLaunchID: "launch-current", AgentSessionID: "native-thread-1",
				},
			}
			runtime.aliveByHandle = map[string]bool{"pane-mer-1": true}
			shells := &fakeShellTerminalCloser{}
			manager.SetShellTerminalCloser(shells)
			if err := manager.StopAgentsForQuit(context.Background()); err != nil {
				t.Fatal(err)
			}
			if len(shells.began) != 0 || len(shells.suspended) != 1 || len(shells.ended) != 1 {
				t.Fatalf("quit must keep the session's shells to restore: began=%v suspended=%v released=%v",
					shells.began, shells.suspended, shells.ended)
			}
			got := store.sessions["mer-1"]
			if runtime.destroyed != 1 || got.IsTerminated || got.Activity.State != domain.ActivityExited {
				t.Fatalf("destroyed=%d, session=%+v", runtime.destroyed, got)
			}
			if got.Metadata.WorkspacePath != "/ws/mer-1" || got.Metadata.Branch != "ao/mer-1" ||
				got.Metadata.AgentSessionID != "native-thread-1" || got.Metadata.RuntimeReleasedLaunchID != "launch-current" {
				t.Fatalf("resumable identity changed: %+v", got.Metadata)
			}
			if workspace.destroyed != 0 {
				t.Fatal("desktop quit removed a worktree")
			}
		})
	}
}

func TestStopAgentsForQuitPreservesUpdatedAt(t *testing.T) {
	before := time.Date(2026, 8, 2, 11, 0, 0, 0, time.UTC)
	cases := []struct {
		name string
		rec  domain.SessionRecord
	}{
		{
			name: "tui",
			rec: domain.SessionRecord{
				ID: "mer-tui", ProjectID: "mer", Kind: domain.KindWorker, Harness: domain.HarnessCodex, Mode: domain.SessionModeTUI,
				Activity: domain.Activity{State: domain.ActivityIdle, LastActivityAt: before}, UpdatedAt: before,
				Metadata: domain.SessionMetadata{WorkspacePath: "/ws/mer-tui", Branch: "ao/mer-tui", RuntimeHandleID: "pane-mer-tui", RuntimeLaunchID: "launch-1"},
			},
		},
		{
			name: "chat",
			rec: domain.SessionRecord{
				ID: "mer-chat", ProjectID: "mer", Kind: domain.KindWorker, Harness: domain.HarnessCodex, Mode: domain.SessionModeChat,
				Activity: domain.Activity{State: domain.ActivityIdle, LastActivityAt: before}, UpdatedAt: before,
				Metadata: domain.SessionMetadata{WorkspacePath: "/ws/mer-chat", Branch: "ao/mer-chat", ProviderConversationID: "conv-1", ControllerGeneration: "gen-1"},
			},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			st := newFakeStore()
			st.projects["mer"] = domain.ProjectRecord{ID: "mer", Config: testRoleAgents()}
			st.sessions[tc.rec.ID] = tc.rec
			rt := &fakeRuntime{aliveByHandle: map[string]bool{"pane-mer-tui": true}}
			chat := &recordingLauncher{}
			var got ports.ActivitySignal
			var recorded bool
			lcm := &contendedActivityLCM{
				fakeLCM: &fakeLCM{store: st},
				before: func(_ int, id domain.SessionID, signal ports.ActivitySignal) {
					if id == tc.rec.ID {
						got = signal
						recorded = true
					}
				},
			}
			manager := New(Deps{
				Runtime: rt, Agents: fakeAgents{}, Workspace: &fakeWorkspace{}, Store: st,
				Messenger: &fakeMessenger{}, Lifecycle: lcm, Chat: chat,
				LookPath: func(string) (string, error) { return "/bin/true", nil },
			})
			if err := manager.StopAgentsForQuit(context.Background()); err != nil {
				t.Fatal(err)
			}
			if !recorded {
				t.Fatalf("%s: expected exited activity signal on quit", tc.rec.ID)
			}
			if got.State != domain.ActivityExited || !got.PreserveUpdatedAt {
				t.Fatalf("%s: signal = %+v, want ActivityExited with PreserveUpdatedAt", tc.rec.ID, got)
			}
		})
	}
}

func TestStopOrchestratorsForQuitSkipsWorkers(t *testing.T) {
	st := newFakeStore()
	st.projects["mer"] = domain.ProjectRecord{ID: "mer", Config: testRoleAgents()}
	st.sessions["mer-worker"] = domain.SessionRecord{
		ID: "mer-worker", ProjectID: "mer", Kind: domain.KindWorker, Harness: domain.HarnessCodex, Mode: domain.SessionModeChat,
		Activity: domain.Activity{State: domain.ActivityActive},
		Metadata: domain.SessionMetadata{WorkspacePath: "/ws/mer-worker", Branch: "ao/mer-worker"},
	}
	st.sessions["mer-orch"] = domain.SessionRecord{
		ID: "mer-orch", ProjectID: "mer", Kind: domain.KindOrchestrator, Harness: domain.HarnessCodex, Mode: domain.SessionModeChat,
		Activity: domain.Activity{State: domain.ActivityActive},
		Metadata: domain.SessionMetadata{WorkspacePath: "/ws/mer-orch", Branch: "ao/mer-orch"},
	}
	chat := &recordingLauncher{}
	manager := New(Deps{
		Runtime: &fakeRuntime{}, Agents: fakeAgents{}, Workspace: &fakeWorkspace{}, Store: st,
		Messenger: &fakeMessenger{}, Lifecycle: &fakeLCM{store: st}, Chat: chat,
		DataDir:  t.TempDir(),
		LookPath: func(string) (string, error) { return "/bin/true", nil },
	})
	if err := manager.StopOrchestratorsForQuit(context.Background()); err != nil {
		t.Fatal(err)
	}
	if st.sessions["mer-worker"].Activity.State != domain.ActivityActive {
		t.Fatalf("worker state = %q, want active", st.sessions["mer-worker"].Activity.State)
	}
	if st.sessions["mer-orch"].Activity.State != domain.ActivityExited {
		t.Fatalf("orchestrator state = %q, want exited", st.sessions["mer-orch"].Activity.State)
	}
	if _, err := os.Stat(manager.startAfterRestartPath("mer-orch")); err != nil {
		t.Fatalf("expected orchestrator start-after-restart marker: %v", err)
	}
	if _, err := os.Stat(manager.resumeAfterQuitPath("mer-orch")); err != nil {
		t.Fatalf("expected active orchestrator resume-after-quit marker: %v", err)
	}
	if _, err := os.Stat(manager.resumeAfterQuitPath("mer-worker")); !os.IsNotExist(err) {
		t.Fatalf("worker should not be marked resume-after-quit, err = %v", err)
	}
}
