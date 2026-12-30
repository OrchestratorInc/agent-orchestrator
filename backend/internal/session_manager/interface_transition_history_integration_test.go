package sessionmanager

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/access"
	claudeagent "github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/claudecode"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/lifecycle"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
)

// Exercise production launch selection, lifecycle, Chat and SQLite together.
// Only external runtime and provider I/O are controlled.
func TestInterfaceTransitionNativeHistoryOwnership(t *testing.T) {
	for _, harness := range []domain.AgentHarness{domain.HarnessClaudeCode, domain.HarnessQwen} {
		t.Run(string(harness), func(t *testing.T) {
			for _, tc := range []struct {
				name                   string
				replaceOrchestrator    bool
				removeTranscript       bool
				changeTerminalIdentity bool
			}{
				{name: "transcript_preserved"},
				{name: "transcript_unavailable_on_terminal_restart", removeTranscript: true},
				{name: "project_orchestrator_replacement", replaceOrchestrator: true},
				{name: "existing_terminal_identity_changed", changeTerminalIdentity: true},
			} {
				t.Run(tc.name, func(t *testing.T) {
					ctx := context.Background()
					dir := t.TempDir()
					workspace := filepath.Join(dir, "workspace")
					configDir := filepath.Join(dir, "claude")
					binDir := filepath.Join(dir, "bin")
					for _, path := range []string{workspace, filepath.Join(configDir, "projects", "scratch"), binDir} {
						if err := os.MkdirAll(path, 0700); err != nil {
							t.Fatal(err)
						}
					}
					if err := os.WriteFile(filepath.Join(binDir, "claude"), []byte("test executable"), 0700); err != nil {
						t.Fatal(err)
					}
					t.Setenv("PATH", binDir+string(os.PathListSeparator)+os.Getenv("PATH"))
					t.Setenv("CLAUDE_CONFIG_DIR", configDir)
					st := sqlitetest.MustOpenAt(t, dir)
					project := domain.ProjectRecord{ID: "history", Path: workspace, RegisteredAt: time.Now(), Config: testRoleAgents()}
					project.Config.Orchestrator.Harness = harness
					project.Config.Env = map[string]string{"CLAUDE_CONFIG_DIR": configDir}
					if err := st.UpsertProject(ctx, project); err != nil {
						t.Fatal(err)
					}
					original := "bb786e64-3b86-44cb-8d34-eafae933d8e4"
					freshID := claudeagent.SessionUUID
					var agent ports.Agent = claudeagent.New()
					if harness != domain.HarnessClaudeCode {
						original = "opaque-native-original"
						freshID = func(id string) string { return "opaque-native-" + id }
						agent = nativeOwnershipAgent{configDir: configDir}
					}
					originalTranscript := filepath.Join(configDir, "projects", "scratch", original+".jsonl")
					if err := os.WriteFile(originalTranscript, []byte("{\"type\":\"user\",\"message\":\"terminal question\"}\n"), 0600); err != nil {
						t.Fatal(err)
					}
					sess, err := st.CreateSession(ctx, domain.SessionRecord{
						ProjectID: domain.ProjectID(project.ID), Kind: domain.KindOrchestrator, Harness: harness,
						Mode:      domain.SessionModeChat,
						Activity:  domain.Activity{State: domain.ActivityIdle, LastActivityAt: time.Now()},
						Metadata:  domain.SessionMetadata{WorkspacePath: workspace, Branch: "main", ProviderConversationID: original},
						CreatedAt: time.Now(), UpdatedAt: time.Now(),
					})
					if err != nil {
						t.Fatal(err)
					}
					conv, err := st.CreateConversation(ctx, "history-conversation", domain.ConversationScopeProject, domain.ProjectID(project.ID), sess.ID, time.Now())
					if err != nil {
						t.Fatal(err)
					}
					initial, err := st.ConversationBranch(ctx, conv.ID, conv.ActiveBranchID)
					if err != nil {
						t.Fatal(err)
					}
					if initial.ProviderConversationID != original || conv.LatestSequence != 0 {
						t.Fatalf("initial ownership inconsistent: %+v %+v", conv, initial)
					}

					resumeCalls := 0
					expectedNativeID := original
					svc := chatsvc.New(chatsvc.Options{
						Store: st, Sessions: st, Log: slog.New(slog.DiscardHandler), NewID: uuid.NewString,
						Reader: chatsvc.SnapshotReaderFunc(func(ctx context.Context, id string) (chatsvc.ConversationRows, error) {
							r, err := st.LoadConversationSnapshot(ctx, id)
							return chatsvc.ConversationRows{Conversation: r.Conversation, Turns: r.Turns, Messages: r.Messages, Activities: r.Activities}, err
						}),
						Drivers: integrationChatRegistry{harness: nativeOwnershipDriver{integrationChatDriver{harness: harness,
							resume: func() ports.ChatConversation {
								resumeCalls++
								return &nativeOwnershipHistory{integrationChatConversation: newIntegrationChatConversation(expectedNativeID)}
							},
							start: func() ports.ChatConversation {
								t.Error("unexpected fresh Chat")
								return newIntegrationChatConversation(original)
							},
						}}},
					})
					t.Cleanup(func() { svc.StopAll(context.Background()) })
					log := &[]string{}
					runtime := &transitionRuntime{fakeRuntime: &fakeRuntime{}, log: log}
					lcm := lifecycle.New(st, nil)
					m := New(Deps{
						Store: st, Lifecycle: lcm, Chat: integrationChatLauncher{svc},
						Agents: singleAgent{agent: agent}, Runtime: runtime,
						Workspace: &fakeWorkspace{path: workspace}, Messenger: &fakeMessenger{}, DataDir: dir,
						LookPath:   func(string) (string, error) { return "/bin/true", nil },
						Executable: func() (string, error) { return filepath.Join(dir, "bin", "ao"), nil }, Logger: slog.New(slog.DiscardHandler),
					})
					useFastInterfaceTransitionTimings(m)
					if _, err := m.resumeChatController(ctx, "initial Chat", sess, project,
						ports.WorkspaceInfo{Path: workspace, Branch: "main"}, false, false, ""); err != nil {
						t.Fatal(err)
					}
					getSession := func() domain.SessionRecord {
						rec, found, err := st.GetSession(ctx, sess.ID)
						if err != nil || !found {
							t.Fatalf("get session: found=%v err=%v", found, err)
						}
						return rec
					}
					wait := func(id string) domain.SessionInterfaceTransition {
						for deadline := time.Now().Add(10 * time.Second); time.Now().Before(deadline); {
							tr, found, err := st.GetSessionInterfaceTransition(ctx, id)
							if err != nil || !found {
								t.Fatalf("get transition: found=%v err=%v", found, err)
							}
							if tr.Phase.Terminal() {
								return tr
							}
							time.Sleep(10 * time.Millisecond)
						}
						t.Fatal("transition timeout")
						return domain.SessionInterfaceTransition{}
					}

					if tc.replaceOrchestrator {
						if err := svc.StopChat(ctx, sess.ID); err != nil {
							t.Fatal(err)
						}
						if err := lcm.MarkTerminated(ctx, sess.ID); err != nil {
							t.Fatal(err)
						}
						sess, _, _, err = m.Spawn(ctx, ports.SpawnConfig{ProjectID: domain.ProjectID(project.ID), Kind: domain.KindOrchestrator, RequestedMode: domain.SessionModeTUI})
						if err != nil {
							t.Fatal(err)
						}
						if sess.ID == initial.SessionID {
							t.Fatal("replacement reused the previous session")
						}
					} else {
						toTerminal, err := m.StartInterfaceTransition(ctx, sess.ID, domain.SessionModeTUI, domain.SessionInterfaceTransitionInterrupt, domain.SessionInterfaceTransitionHistoryStrict)
						if err != nil {
							t.Fatal(err)
						}
						first := wait(toTerminal.ID)
						if first.Phase != domain.SessionInterfaceTransitionCompleted {
							t.Fatalf("first switch: %s %s", first.Phase, first.ErrorDetail)
						}
						if first.NativeConversationID != original {
							t.Fatalf("expected native continuity, got id=%q", first.NativeConversationID)
						}
						terminal := getSession()
						if err := lcm.ApplyActivitySignal(ctx, sess.ID, ports.ActivitySignal{
							Valid: true, State: domain.ActivityExited, LaunchID: terminal.Metadata.RuntimeLaunchID,
						}); err != nil {
							t.Fatal(err)
						}
						runtime.aliveByHandle[terminal.Metadata.RuntimeHandleID] = false
						runtime.runtimeOccupied = false
						if tc.removeTranscript {
							if err := os.Rename(originalTranscript, originalTranscript+".unavailable"); err != nil {
								t.Fatal(err)
							}
						}
						restored, err := m.ResumeAgentWithMode(ctx, sess.ID)
						if tc.removeTranscript {
							if err != nil || restored.Mode != RestoreModeFresh {
								t.Fatalf("missing transcript must recover Terminal without erasing Chat history: result=%+v err=%v", restored, err)
							}
							rows, err := st.LoadConversationSnapshot(ctx, conv.ID)
							if err != nil || len(rows.Messages) != 2 || rows.Conversation.ActiveBranchID != initial.ID {
								t.Fatalf("Terminal fallback changed retained Chat history: %+v err=%v", rows, err)
							}
						}
						if err != nil {
							t.Fatal(err)
						}
					}
					// Exercise native identity selection through the generated launch command.
					argv := runtime.lastCfg.Argv
					terminalID := ""
					for i, arg := range argv {
						if (arg == "--session-id" || arg == "--resume") && i+1 < len(argv) {
							terminalID = argv[i+1]
						}
					}
					if terminalID == "" {
						t.Fatalf("fresh launch has no native ID: %v", argv)
					}
					if tc.changeTerminalIdentity {
						// Simulate a native context change after launch.
						terminalID = freshID(string(sess.ID))
					}
					if tc.replaceOrchestrator || tc.changeTerminalIdentity || tc.removeTranscript {
						expectedNativeID = freshID(string(sess.ID))
					}
					if terminalID != expectedNativeID {
						t.Fatalf("native identity = %q, want %q", terminalID, expectedNativeID)
					}
					terminal := getSession()
					transcript := filepath.Join(configDir, "projects", "scratch", terminalID+".jsonl")
					if err := os.WriteFile(transcript, []byte("{\"type\":\"user\",\"message\":\"terminal question\"}\n"), 0600); err != nil {
						t.Fatal(err)
					}
					if err := lcm.ApplyActivitySignal(ctx, sess.ID, ports.ActivitySignal{
						Valid: true, State: domain.ActivityIdle, AgentSessionID: terminalID, LaunchID: terminal.Metadata.RuntimeLaunchID,
						LatestUserPrompt: "terminal question", LatestAssistantUpdate: "terminal answer", TranscriptPath: transcript,
					}); err != nil {
						t.Fatal(err)
					}
					terminal = getSession()
					if terminal.Metadata.AgentSessionID != terminalID || terminal.Metadata.AgentSessionIDLaunchID != terminal.Metadata.RuntimeLaunchID {
						t.Fatalf("hook not accepted: %+v", terminal.ControllerOwner())
					}
					toChat, err := m.StartInterfaceTransition(ctx, sess.ID, domain.SessionModeChat, domain.SessionInterfaceTransitionInterrupt, domain.SessionInterfaceTransitionHistoryStrict)
					if err != nil {
						t.Fatal(err)
					}
					last := wait(toChat.ID)
					if expectedNativeID == original {
						if last.Phase != domain.SessionInterfaceTransitionCompleted || resumeCalls != 2 {
							t.Fatalf("unchanged identity failed: phase=%s detail=%s resumeCalls=%d", last.Phase, last.ErrorDetail, resumeCalls)
						}
						return
					}
					if last.Phase != domain.SessionInterfaceTransitionCompleted {
						t.Fatalf("ordinary Terminal resume left Chat unusable: %s", last.ErrorDetail)
					}
					assertHistory := func() {
						t.Helper()
						rows, err := st.LoadConversationSnapshot(ctx, conv.ID)
						if err != nil {
							t.Fatal(err)
						}
						if len(rows.Turns) != 2 || len(rows.Messages) != 4 {
							t.Fatalf("independent native histories were conflated: turns=%d messages=%d", len(rows.Turns), len(rows.Messages))
						}
						if rows.Turns[0].BranchID != initial.ID || rows.Turns[1].BranchID != interfaceTransitionProviderBoundaryID(last.ID) {
							t.Fatalf("wrong history ownership: %+v", rows.Turns)
						}
						if len(rows.Activities) != 1 || rows.Activities[0].ProviderItemID != interfaceTransitionProviderBoundaryID(last.ID)+":context-boundary" {
							t.Fatalf("missing or duplicate context boundary: %+v", rows.Activities)
						}
						old, err := st.ConversationBranch(ctx, conv.ID, initial.ID)
						if err != nil || old.ProviderConversationID != original || old.SessionID != initial.SessionID {
							t.Fatalf("old native ownership was rewritten: %+v err=%v", old, err)
						}
					}
					assertHistory()
					if err := svc.StopChat(ctx, sess.ID); err != nil {
						t.Fatal(err)
					}
					if _, err := m.resumeChatController(ctx, "retry", getSession(), project,
						ports.WorkspaceInfo{Path: workspace, Branch: "main"}, false, false, ""); err != nil {
						t.Fatal(err)
					}
					assertHistory()
				})
			}
		})
	}
}

// A non-Claude handoff-capable adapter with opaque IDs. It deliberately uses
// no Claude identity, UUID derivation, or production adapter implementation.
type nativeOwnershipAgent struct {
	transitionAgent
	configDir string
}

func (a nativeOwnershipAgent) GetLaunchCommand(_ context.Context, cfg ports.LaunchConfig) ([]string, error) {
	return []string{"launch", "--session-id", "opaque-native-" + cfg.SessionID}, nil
}

func (a nativeOwnershipAgent) GetRestoreCommand(_ context.Context, cfg ports.RestoreConfig) ([]string, bool, error) {
	id := cfg.Session.Metadata[ports.MetadataKeyAgentSessionID]
	return []string{"launch", "--resume", id}, id != "", nil
}

func (a nativeOwnershipAgent) NativeConversationExists(_ context.Context, _ ports.SessionRef, id string, _ map[string]string) (bool, error) {
	_, err := os.Stat(filepath.Join(a.configDir, "projects", "scratch", id+".jsonl"))
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	return err == nil, err
}

type nativeOwnershipHistory struct {
	*integrationChatConversation
	scope string
}

type nativeOwnershipDriver struct{ integrationChatDriver }

func (d nativeOwnershipDriver) Resume(ctx context.Context, cfg ports.ChatResumeConfig) (ports.ChatConversation, error) {
	conversation, err := d.integrationChatDriver.Resume(ctx, cfg)
	if history, ok := conversation.(*nativeOwnershipHistory); ok {
		history.scope = cfg.ProviderScopeID
	}
	return conversation, err
}

func (c *nativeOwnershipHistory) ReadHistory(context.Context) ([]ports.ChatEvent, error) {
	events := []ports.ChatEvent{
		{Kind: ports.ChatEventTurnStarted, ProviderConversationID: c.providerID, ProviderTurnID: "terminal-turn", ProviderEventID: "turn-start"},
		{Kind: ports.ChatEventUserMessageCompleted, ProviderConversationID: c.providerID, ProviderTurnID: "terminal-turn", ProviderItemID: "user", ProviderEventID: "user-event", Text: "terminal question"},
		{Kind: ports.ChatEventMessageCompleted, ProviderConversationID: c.providerID, ProviderTurnID: "terminal-turn", ProviderItemID: "assistant", ProviderEventID: "assistant-event", Text: "terminal answer"},
		{Kind: ports.ChatEventTurnCompleted, ProviderConversationID: c.providerID, ProviderTurnID: "terminal-turn", ProviderEventID: "turn-end"},
	}
	// Like the real ACP driver, namespace opaque IDs using the reserved scope.
	// Native A and B deliberately reuse both opaque IDs and identical text.
	for i := range events {
		events[i].ProviderTurnID = c.scope + ":" + events[i].ProviderTurnID
		events[i].ProviderEventID = c.scope + ":" + events[i].ProviderEventID
		if events[i].ProviderItemID != "" {
			events[i].ProviderItemAliases = []string{events[i].ProviderItemID}
			events[i].ProviderItemID = c.scope + ":" + events[i].ProviderItemID
		}
	}
	return events, nil
}

type permissionRecordingDriver struct {
	nativeOwnershipDriver
	launched *[]ports.PermissionMode
}

func (d permissionRecordingDriver) Start(ctx context.Context, cfg ports.ChatStartConfig) (ports.ChatConversation, error) {
	*d.launched = append(*d.launched, cfg.Permissions)
	return d.nativeOwnershipDriver.Start(ctx, cfg)
}

func (d permissionRecordingDriver) Resume(ctx context.Context, cfg ports.ChatResumeConfig) (ports.ChatConversation, error) {
	*d.launched = append(*d.launched, cfg.Permissions)
	return d.nativeOwnershipDriver.Resume(ctx, cfg)
}

type unreliableStore struct {
	*sqlite.Store
	failSettings atomic.Bool
}

func (s *unreliableStore) SetConversationSettings(ctx context.Context, id string, settings domain.ConversationSettings, now time.Time) error {
	if s.failSettings.Load() {
		return errors.New("settings write failed")
	}
	return s.Store.SetConversationSettings(ctx, id, settings, now)
}

type readOnlyCodexFixture struct {
	t              *testing.T
	st             *unreliableStore
	svc            *chatsvc.Service
	m              *Manager
	lcm            *lifecycle.Manager
	runtime        *transitionRuntime
	drivers        integrationChatRegistry
	dir, configDir string
	id             domain.SessionID
	launched       []ports.PermissionMode
	opened         []*nativeOwnershipHistory
}

// newReadOnlyCodexFixture starts a Codex worker under an orchestrator that asks.
func newReadOnlyCodexFixture(t *testing.T, mode domain.SessionMode) *readOnlyCodexFixture {
	t.Helper()
	ctx := context.Background()
	settle, poll := tuiSwitchTargetSettle, tuiSwitchTargetSettlePoll
	tuiSwitchTargetSettle, tuiSwitchTargetSettlePoll = 20*time.Millisecond, 5*time.Millisecond
	t.Cleanup(func() { tuiSwitchTargetSettle, tuiSwitchTargetSettlePoll = settle, poll })
	dir := t.TempDir()
	f := &readOnlyCodexFixture{t: t, st: &unreliableStore{Store: sqlitetest.MustOpenAt(t, dir)}, drivers: integrationChatRegistry{}, dir: dir, configDir: filepath.Join(dir, "native")}
	workspace := filepath.Join(dir, "workspace")
	for _, path := range []string{workspace, filepath.Join(f.configDir, "projects", "scratch")} {
		if err := os.MkdirAll(path, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	project := domain.ProjectRecord{ID: "readonly", Path: workspace, RegisteredAt: time.Now(), Config: testRoleAgents()}
	if err := f.st.UpsertProject(ctx, project); err != nil {
		t.Fatal(err)
	}
	parent, err := f.st.CreateSession(ctx, domain.SessionRecord{
		ProjectID: "readonly", Kind: domain.KindOrchestrator, Harness: domain.HarnessClaudeCode, Mode: domain.SessionModeTUI,
		Activity:  domain.Activity{State: domain.ActivityIdle, LastActivityAt: time.Now()},
		Metadata:  domain.SessionMetadata{WorkspacePath: workspace, Branch: "main", Permissions: domain.PermissionModeDefault},
		CreatedAt: time.Now(), UpdatedAt: time.Now(),
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, harness := range []domain.AgentHarness{domain.HarnessCodex, domain.HarnessClaudeCode, domain.HarnessQwen, domain.HarnessPi} {
		if err := os.WriteFile(f.transcript(harness), []byte("{}\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		open := func(id string) ports.ChatConversation {
			f.opened = append(f.opened, &nativeOwnershipHistory{integrationChatConversation: newIntegrationChatConversation(id)})
			return f.opened[len(f.opened)-1]
		}
		starts := 0
		f.drivers[harness] = permissionRecordingDriver{nativeOwnershipDriver{integrationChatDriver{
			harness: harness,
			start: func() ports.ChatConversation {
				starts++
				if starts > 1 {
					return open(fmt.Sprintf("%s-%d", f.nativeID(harness), starts))
				}
				return open(f.nativeID(harness))
			},
			resume: func() ports.ChatConversation { return open(f.nativeID(harness)) },
		}}, &f.launched}
	}
	f.open()
	t.Cleanup(func() { f.svc.StopAll(context.Background()) })
	rec, _, _, err := f.m.Spawn(ctx, ports.SpawnConfig{
		ProjectID: "readonly", Kind: domain.KindWorker, Harness: domain.HarnessCodex, ParentSessionID: parent.ID, RequestedMode: mode,
	})
	if err != nil {
		t.Fatal(err)
	}
	f.id = rec.ID
	return f
}

func (f *readOnlyCodexFixture) open() {
	f.svc = chatsvc.New(chatsvc.Options{
		Store: f.st, Sessions: f.st, Log: slog.New(slog.DiscardHandler), NewID: uuid.NewString, Drivers: f.drivers,
		Reader: chatsvc.SnapshotReaderFunc(func(ctx context.Context, id string) (chatsvc.ConversationRows, error) {
			r, err := f.st.LoadConversationSnapshot(ctx, id)
			return chatsvc.ConversationRows{Conversation: r.Conversation, ActiveBranch: r.ActiveBranch, Turns: r.Turns, Messages: r.Messages, Activities: r.Activities}, err
		}),
	})
	f.runtime = &transitionRuntime{fakeRuntime: &fakeRuntime{}, log: &[]string{}}
	f.lcm = lifecycle.New(f.st, nil)
	f.m = New(Deps{
		Store: f.st, Lifecycle: f.lcm, Chat: integrationChatLauncher{f.svc}, Runtime: f.runtime,
		Agents: testAgentRegistry{
			domain.HarnessCodex:      nativeOwnershipAgent{configDir: f.configDir},
			domain.HarnessClaudeCode: nativeOwnershipAgent{configDir: f.configDir},
			domain.HarnessQwen:       nativeOwnershipAgent{configDir: f.configDir},
			domain.HarnessPi:         nativeOwnershipAgent{configDir: f.configDir},
		},
		Workspace: &fakeWorkspace{path: filepath.Join(f.dir, "workspace")}, Messenger: &fakeMessenger{}, DataDir: f.dir,
		LookPath:   func(string) (string, error) { return "/bin/true", nil },
		Executable: func() (string, error) { return filepath.Join(f.dir, "bin", "ao"), nil }, Logger: slog.New(slog.DiscardHandler),
	})
	useFastInterfaceTransitionTimings(f.m)
}

func (f *readOnlyCodexFixture) restart() {
	f.t.Helper()
	ctx := context.Background()
	f.svc.StopAll(ctx)
	at := time.Now().UTC()
	if _, err := f.st.SetSessionHibernated(ctx, f.id, f.session().Revision, &at); err != nil {
		f.t.Fatal(err)
	}
	f.open()
	if err := f.m.WakeHibernatedChat(ctx, f.id); err != nil {
		f.t.Fatal(err)
	}
}

func (f *readOnlyCodexFixture) switchChat(request domain.ProviderSwitchRequest) {
	f.t.Helper()
	if err := f.svc.SwitchProvider(context.Background(), f.id, request); err != nil {
		f.t.Fatal(err)
	}
}

func (f *readOnlyCodexFixture) switchTerminal(target domain.AgentHarness, want domain.PermissionMode) {
	f.t.Helper()
	if err := f.m.SwitchTUIProvider(context.Background(), f.id, domain.ProviderSwitchRequest{TargetHarness: target, Force: true}); err != nil {
		f.t.Fatal(err)
	}
	if got := f.runtime.lastCfg.Env[EnvPermissionMode]; got != string(want) {
		f.t.Fatalf("%s in Terminal launched in %q, want %q", target, got, want)
	}
}

func (*readOnlyCodexFixture) nativeID(harness domain.AgentHarness) string {
	return "opaque-native-" + string(harness)
}

func (f *readOnlyCodexFixture) transcript(harness domain.AgentHarness) string {
	return filepath.Join(f.configDir, "projects", "scratch", f.nativeID(harness)+".jsonl")
}

func (f *readOnlyCodexFixture) session() domain.SessionRecord {
	f.t.Helper()
	rec, found, err := f.st.GetSession(context.Background(), f.id)
	if err != nil || !found {
		f.t.Fatalf("get session: found=%v err=%v", found, err)
	}
	return rec
}

func (f *readOnlyCodexFixture) finishTerminalTurn() {
	f.t.Helper()
	rec := f.session()
	if err := f.lcm.ApplyActivitySignal(context.Background(), f.id, ports.ActivitySignal{
		Valid: true, State: domain.ActivityIdle, AgentSessionID: f.nativeID(rec.Harness), LaunchID: rec.Metadata.RuntimeLaunchID,
		LatestUserPrompt: "terminal question", LatestAssistantUpdate: "terminal answer", TranscriptPath: f.transcript(rec.Harness),
	}); err != nil {
		f.t.Fatal(err)
	}
}

func (f *readOnlyCodexFixture) moveTo(mode domain.SessionMode) {
	f.t.Helper()
	ctx := context.Background()
	started, err := f.m.StartInterfaceTransition(ctx, f.id, mode, domain.SessionInterfaceTransitionInterrupt, domain.SessionInterfaceTransitionHistoryStrict)
	if err != nil {
		f.t.Fatal(err)
	}
	for deadline := time.Now().Add(10 * time.Second); time.Now().Before(deadline); time.Sleep(10 * time.Millisecond) {
		tr, found, err := f.st.GetSessionInterfaceTransition(ctx, started.ID)
		if err != nil || !found {
			f.t.Fatalf("get transition: found=%v err=%v", found, err)
		}
		if tr.Phase == domain.SessionInterfaceTransitionCompleted {
			return
		}
		if tr.Phase.Terminal() {
			f.t.Fatalf("move to %s: %s %s", mode, tr.Phase, tr.ErrorDetail)
		}
	}
	f.t.Fatalf("move to %s timed out", mode)
}

func (f *readOnlyCodexFixture) assertChatMode(want domain.PermissionMode) {
	f.t.Helper()
	conversation, err := f.st.ConversationForSession(context.Background(), f.id)
	if err != nil {
		f.t.Fatal(err)
	}
	if len(f.launched) == 0 || f.launched[len(f.launched)-1] != want || conversation.Settings.ApprovalMode != want {
		f.t.Fatalf("chat launches = %q, saved mode = %q; want %q", f.launched, conversation.Settings.ApprovalMode, want)
	}
}

func TestReadOnlyCodexStaysReadOnlyAfterSwitchingAgentsInChatThenTerminal(t *testing.T) {
	for _, tc := range []struct {
		name          string
		via           domain.AgentHarness
		settingsWrite bool
	}{
		{"straight back to Codex", "", true},
		{"the settings write fails", "", false},
		{"through a third agent", domain.HarnessQwen, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newReadOnlyCodexFixture(t, domain.SessionModeChat)
			f.assertChatMode(domain.PermissionModeAsk)
			f.switchChat(domain.ProviderSwitchRequest{TargetHarness: domain.HarnessClaudeCode})
			f.assertChatMode(domain.PermissionModeDefault)
			f.moveTo(domain.SessionModeTUI)
			if tc.via != "" {
				f.switchTerminal(tc.via, domain.PermissionModeDefault)
				f.finishTerminalTurn()
				f.moveTo(domain.SessionModeChat)
				f.switchChat(domain.ProviderSwitchRequest{TargetHarness: domain.HarnessCodex})
			} else {
				f.st.failSettings.Store(!tc.settingsWrite)
				f.switchTerminal(domain.HarnessCodex, domain.PermissionModeAsk)
				f.st.failSettings.Store(false)
				f.finishTerminalTurn()
				f.moveTo(domain.SessionModeChat)
			}
			f.assertChatMode(domain.PermissionModeAsk)
		})
	}
}

func TestClaudeOpenedInChatAfterAReadOnlyCodexSavesItsOwnMode(t *testing.T) {
	f := newReadOnlyCodexFixture(t, domain.SessionModeChat)
	f.moveTo(domain.SessionModeTUI)
	f.switchTerminal(domain.HarnessClaudeCode, domain.PermissionModeDefault)
	f.finishTerminalTurn()
	f.moveTo(domain.SessionModeChat)
	f.assertChatMode(domain.PermissionModeDefault)
	if got := f.session().Metadata.Permissions; got != domain.PermissionModeAsk {
		t.Fatalf("session's saved mode = %q, want ask", got)
	}
	f.switchChat(domain.ProviderSwitchRequest{TargetHarness: domain.HarnessCodex})
	f.assertChatMode(domain.PermissionModeAsk)
}

func TestReadOnlyCodexIsNeverRaisedInChat(t *testing.T) {
	ctx := context.Background()
	f := newReadOnlyCodexFixture(t, domain.SessionModeChat)
	refuse := func(step string, err error) {
		t.Helper()
		if !errors.Is(err, chatsvc.ErrReadOnlySession) {
			t.Fatalf("%s: %v, want refusal", step, err)
		}
	}
	looser := []domain.PermissionMode{domain.PermissionModeDefault, domain.PermissionModeAcceptEdits, domain.PermissionModeAuto, domain.PermissionModeBypassPermissions}
	for _, caller := range []string{access.CallerUser, access.CallerSession} {
		callerCtx := access.WithCaller(ctx, access.Caller{Kind: caller, ID: "readonly-1"})
		for _, mode := range looser {
			_, err := f.svc.SetTurnSettings(callerCtx, f.id, domain.ConversationSettings{ApprovalMode: mode})
			refuse(caller+" picks "+string(mode), err)
			request := domain.ProviderSwitchRequest{TargetHarness: domain.HarnessCodex, PermissionMode: mode}
			refuse(caller+" switches with "+string(mode), f.svc.SwitchProvider(callerCtx, f.id, request))
			_, err = f.svc.SwitchProviderAndSend(callerCtx, f.id, request, ports.ChatUserMessage{Text: "go", ClientMessageID: caller + string(mode), Origin: domain.MessageOriginHuman})
			refuse(caller+" sends with "+string(mode), err)
		}
	}
	f.assertChatMode(domain.PermissionModeAsk)

	f.switchChat(domain.ProviderSwitchRequest{TargetHarness: domain.HarnessClaudeCode, PermissionMode: domain.PermissionModeBypassPermissions})
	snapshot, err := f.svc.Snapshot(ctx, f.id)
	if err != nil || !snapshot.CodexReadOnly {
		t.Fatalf("snapshot while Claude runs: Codex read-only = %v, %v; want true", snapshot.CodexReadOnly, err)
	}
	f.moveTo(domain.SessionModeTUI)
	f.switchTerminal(domain.HarnessCodex, domain.PermissionModeAsk)
	f.finishTerminalTurn()
	f.moveTo(domain.SessionModeChat)
	f.assertChatMode(domain.PermissionModeAsk)
	f.restart()
	f.assertChatMode(domain.PermissionModeAsk)

	f.switchChat(domain.ProviderSwitchRequest{TargetHarness: domain.HarnessClaudeCode, PermissionMode: domain.PermissionModeBypassPermissions})
	refuse("back to Codex with auto", f.svc.SwitchProvider(ctx, f.id, domain.ProviderSwitchRequest{TargetHarness: domain.HarnessCodex, PermissionMode: domain.PermissionModeAuto}))
	f.switchChat(domain.ProviderSwitchRequest{TargetHarness: domain.HarnessCodex})
	f.assertChatMode(domain.PermissionModeAsk)
}

func TestReadOnlyCodexTurnIgnoresALooserSavedMode(t *testing.T) {
	ctx := context.Background()
	f := newReadOnlyCodexFixture(t, domain.SessionModeChat)
	controller, err := f.svc.Controller(f.id)
	if err != nil {
		t.Fatal(err)
	}
	if err := controller.SetSettings(ctx, domain.ConversationSettings{ApprovalMode: domain.PermissionModeDefault}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.svc.Send(ctx, f.id, ports.ChatUserMessage{Text: "go", Origin: domain.MessageOriginHuman}); err != nil {
		t.Fatal(err)
	}
	conversation := f.opened[len(f.opened)-1]
	for deadline := time.Now().Add(10 * time.Second); time.Now().Before(deadline); time.Sleep(10 * time.Millisecond) {
		conversation.mu.Lock()
		sent := slices.Clone(conversation.sent)
		conversation.mu.Unlock()
		if len(sent) == 0 {
			continue
		}
		if got := sent[0].Settings.Approval; got != domain.PermissionModeAsk {
			t.Fatalf("turn sent in %q, want ask", got)
		}
		return
	}
	t.Fatal("the turn was never sent")
}

func TestRefusedModeLeavesTheRunningCodexTurnAlone(t *testing.T) {
	ctx := context.Background()
	f := newReadOnlyCodexFixture(t, domain.SessionModeChat)
	turn, err := f.svc.Send(ctx, f.id, ports.ChatUserMessage{Text: "go", Origin: domain.MessageOriginHuman})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.svc.SwitchAndContinue(ctx, f.id, chatsvc.SwitchAndContinueRequest{
		ExpectedTurnID: turn.ID, IdempotencyKey: "looser", PermissionMode: domain.PermissionModeAuto,
	}); !errors.Is(err, chatsvc.ErrReadOnlySession) {
		t.Fatalf("continuing in auto: %v, want refusal", err)
	}
	conversation := f.opened[len(f.opened)-1]
	if got := conversation.interrupts.Load(); got != 0 {
		t.Fatalf("the refused switch interrupted the turn %d times", got)
	}
}

func TestReadOnlyCodexIsNeverRaisedInTerminal(t *testing.T) {
	ctx := context.Background()
	f := newReadOnlyCodexFixture(t, domain.SessionModeTUI)
	f.finishTerminalTurn()
	for _, request := range []domain.ProviderSwitchRequest{
		{TargetHarness: domain.HarnessCodex, PermissionMode: domain.PermissionModeDefault},
		{TargetHarness: domain.HarnessCodex, PermissionMode: domain.PermissionModeAcceptEdits},
		{TargetHarness: domain.HarnessCodex, PermissionMode: domain.PermissionModeBypassPermissions},
		{TargetHarness: domain.HarnessClaudeCode, PermissionMode: domain.PermissionModeBypassPermissions},
		{TargetHarness: domain.HarnessPi},
		{TargetHarness: domain.HarnessPi, PermissionMode: domain.PermissionModeDefault},
	} {
		request.Force = true
		var refusal *domain.ProviderSwitchError
		err := f.m.SwitchTUIProvider(ctx, f.id, request)
		if !errors.As(err, &refusal) || refusal.Kind != domain.ProviderSwitchRefusalUnsupported || !strings.Contains(refusal.Detail, "start a new session") {
			t.Fatalf("%s in %s: %v, want refusal", request.TargetHarness, request.PermissionMode, err)
		}
		if got := f.session().Harness; got != domain.HarnessCodex || f.runtime.destroyed != 0 {
			t.Fatalf("after refusing %s: agent = %s, stopped terminals = %d; want Codex untouched", request.TargetHarness, got, f.runtime.destroyed)
		}
	}
	if err := f.m.SwitchTUIProvider(ctx, f.id, domain.ProviderSwitchRequest{TargetHarness: domain.HarnessClaudeCode, PermissionMode: domain.PermissionModeDefault, Force: true}); err != nil {
		t.Fatal(err)
	}
	f.finishTerminalTurn()
	f.switchTerminal(domain.HarnessCodex, domain.PermissionModeAsk)
	if got := f.session().Metadata.Permissions; got != domain.PermissionModeAsk {
		t.Fatalf("saved mode = %q, want ask", got)
	}
}

func TestReadOnlyCodexTerminalSavesItsModeWhenFirstOpenedInChat(t *testing.T) {
	f := newReadOnlyCodexFixture(t, domain.SessionModeTUI)
	f.finishTerminalTurn()
	f.moveTo(domain.SessionModeChat)
	f.assertChatMode(domain.PermissionModeAsk)
}

func TestReadOnlySessionRefusesTerminalForAnAgentThatCannotAsk(t *testing.T) {
	f := newReadOnlyCodexFixture(t, domain.SessionModeChat)
	f.switchChat(domain.ProviderSwitchRequest{TargetHarness: domain.HarnessPi})
	_, err := f.m.StartInterfaceTransition(context.Background(), f.id, domain.SessionModeTUI, domain.SessionInterfaceTransitionInterrupt, domain.SessionInterfaceTransitionHistoryStrict)
	if !errors.Is(err, ErrInterfaceHandoffUnsupported) || !strings.Contains(err.Error(), "started read only") {
		t.Fatalf("move Pi to Terminal: %v, want refusal", err)
	}
	if status, err := f.m.InterfaceTransitionStatus(context.Background(), f.id); err != nil || status.Supported || status.ReasonCode != "READ_ONLY_SESSION" {
		t.Fatalf("status = %+v, err = %v; want the switch unavailable", status, err)
	}
	if rec := f.session(); rec.Mode != domain.SessionModeChat || rec.Harness != domain.HarnessPi {
		t.Fatalf("session = %s in %s, want Pi still in Chat", rec.Harness, rec.Mode)
	}
}
