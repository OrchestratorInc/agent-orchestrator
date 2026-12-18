package sessionmanager

import (
	"context"
	"errors"
	"testing"
	"testing/synctest"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func TestStopAgentsForQuitPreservesResumableSession(t *testing.T) {
	for _, state := range []domain.ActivityState{domain.ActivityIdle, domain.ActivityExited} {
		t.Run(string(state), func(t *testing.T) {
			manager, store, runtime, workspace := newManager()
			store.sessions["mer-1"] = domain.SessionRecord{
				ID: "mer-1", ProjectID: "mer", Kind: domain.KindWorker, Harness: domain.HarnessCodex,
				Activity: domain.Activity{State: state},
				Metadata: domain.SessionMetadata{
					WorkspacePath: "/ws/mer-1", Branch: "ao/mer-1", RuntimeHandleID: "tmux-mer-1",
					RuntimeLaunchID: "launch-current", AgentSessionID: "native-thread-1",
				},
			}
			runtime.aliveByHandle = map[string]bool{"tmux-mer-1": true}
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
				Metadata: domain.SessionMetadata{WorkspacePath: "/ws/mer-tui", Branch: "ao/mer-tui", RuntimeHandleID: "tmux-mer-tui", RuntimeLaunchID: "launch-1"},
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
			rt := &fakeRuntime{aliveByHandle: map[string]bool{"tmux-mer-tui": true}}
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

// A quit or shutdown stops agents within one budget that the chat teardown
// after it shares, so a session held by a wake is refused at once rather than
// waited for the way a user's stop waits.
func TestStopAgentsForQuitDoesNotWaitForAHeldSession(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		manager, store, runtime, _ := newManager()
		store.sessions["mer-1"] = domain.SessionRecord{
			ID: "mer-1", ProjectID: "mer", Kind: domain.KindWorker, Harness: domain.HarnessCodex,
			Activity: domain.Activity{State: domain.ActivityIdle},
			Metadata: domain.SessionMetadata{WorkspacePath: "/ws/mer-1", RuntimeHandleID: "tmux-mer-1", RuntimeLaunchID: "launch-current"},
		}
		if err := manager.beginAgentResume(context.Background(), "mer-1"); err != nil {
			t.Fatal(err)
		}
		defer manager.endAgentResume("mer-1")
		started := time.Now()
		if err := manager.StopAgentsForQuit(context.Background()); !errors.Is(err, ErrAgentStartInProgress) {
			t.Fatalf("quit = %v, want the wake named as the holder", err)
		}
		if waited := time.Since(started); waited != 0 {
			t.Fatalf("quit waited %v for the wake; want an immediate refusal", waited)
		}
		if runtime.destroyed != 0 {
			t.Fatal("quit stopped an agent its wake still held")
		}
	})
}
