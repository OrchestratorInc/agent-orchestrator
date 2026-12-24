package sessionmanager

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"testing"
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

func TestPromptTakenIgnoresOlderPromptsOfACopiedHistory(t *testing.T) {
	m, st, _, _ := newManager()
	dir := t.TempDir()
	m.agents = singleAgent{agent: transcriptAgent{dir: dir}}
	started := time.Date(2026, time.August, 25, 12, 0, 0, 500_000, time.UTC)
	const instructions = `{"timestamp":"2026-08-25T12:00:00.000Z","type":"response_item","payload":{"role":"user","content":[{"text":"# AGENTS.md\nSay yes"}]}}` + "\n"
	for line, harness := range map[string]domain.AgentHarness{
		`{"type":"user","message":{"content":"yes"},"timestamp":"%s"}` + "\n":                                                                       domain.HarnessClaudeCode,
		`{"timestamp":"%s","type":"event_msg","payload":{"type":"user_message","message":"yes"}}` + "\n":                                            domain.HarnessCodex,
		`{"timestamp":"%s","type":"event_msg","payload":{"type":"item_completed","item":{"type":"UserMessage","content":[{"text":"yes"}]}}}` + "\n": domain.HarnessCodex,
	} {
		id := domain.SessionID(harness)
		st.sessions[id] = domain.SessionRecord{ID: id, ProjectID: "mer", Kind: domain.KindWorker, Harness: harness, Mode: domain.SessionModeChat,
			Metadata: domain.SessionMetadata{ProviderConversationID: string(harness)}}
		history := fmt.Sprintf(line, "2026-08-25T11:00:00.000Z") + instructions
		prompt := domain.UnfinishedPrompt{SessionID: id, SentAt: started}
		for _, want := range []bool{false, true} {
			if err := os.WriteFile(filepath.Join(dir, string(harness)+".jsonl"), []byte(history), 0o600); err != nil {
				t.Fatal(err)
			}
			if got := m.promptTaken(t.Context(), prompt); got != want {
				t.Fatalf("%s: prompt taken = %v, want %v with history:\n%s", harness, got, want, history)
			}
			history += fmt.Sprintf(line, "2026-08-25T12:00:00.000Z")
		}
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
