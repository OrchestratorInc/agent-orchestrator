package sessionmanager

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/sessionenv"
)

// botTransitionStore is the interface-switch test store with one bot, so a
// session in it can be one of that bot's workers.
type botTransitionStore struct {
	*transitionStore
	bot domain.Bot
}

func (s *botTransitionStore) GetBot(_ context.Context, id domain.BotID) (domain.Bot, bool, error) {
	return s.bot, id == s.bot.ID, nil
}

func (s *botTransitionStore) ListBotRepos(context.Context, domain.BotID) ([]domain.BotRepo, error) {
	return nil, nil
}

func (s *botTransitionStore) GetBotRepoByName(context.Context, domain.BotID, string) (domain.BotRepo, bool, error) {
	return domain.BotRepo{}, false, nil
}

func (s *botTransitionStore) SetSessionBotRepos(context.Context, domain.SessionID, []domain.BotRepoID) error {
	return nil
}

func (s *botTransitionStore) ListSessionBotRepoIDs(context.Context, domain.SessionID) ([]domain.BotRepoID, error) {
	return nil, nil
}

// newBotTransitionManager is newTransitionManager with session-1 as a bot's
// scratch worker (no project, no repos) in its bot folder.
func newBotTransitionManager(t *testing.T, mode domain.SessionMode) (*Manager, *transitionStore, *transitionRuntime, *transitionChat) {
	t.Helper()
	manager, store, runtime, chat, _ := newTransitionManager(t, mode)
	manager.dataDir = t.TempDir()
	bots := &botTransitionStore{transitionStore: store, bot: domain.Bot{
		ID: "bot-1", OwnerID: domain.LocalBotOwnerID, Name: "Bot 1",
		Settings: domain.BotSettings{Version: domain.BotSettingsVersion, Worker: domain.RoleOverride{Harness: domain.HarnessClaudeCode}},
		Runtime:  domain.BotRuntimeLocal,
	}}
	manager.store = bots
	rec := store.sessions["session-1"]
	rec.ProjectID, rec.BotID = "", "bot-1"
	rec.Metadata.Branch = ""
	rec.Metadata.WorkspacePath = filepath.Join(manager.dataDir, domain.BotsDirName, "bot-1", "session-1")
	store.sessions["session-1"] = rec
	return manager, store, runtime, chat
}

func TestBotWorkerSwitchesFromTerminalToChat(t *testing.T) {
	manager, store, _, chat := newBotTransitionManager(t, domain.SessionModeTUI)
	status, err := manager.InterfaceTransitionStatus(context.Background(), "session-1")
	if err != nil {
		t.Fatal(err)
	}
	if !status.Supported || status.TargetMode != domain.SessionModeChat {
		t.Fatalf("bot worker in Terminal UI status = %+v, want a supported Chat switch", status)
	}
	transition, err := manager.StartInterfaceTransition(context.Background(), "session-1", domain.SessionModeChat,
		domain.SessionInterfaceTransitionDrain, domain.SessionInterfaceTransitionHistoryStrict)
	if err != nil {
		t.Fatal(err)
	}
	settled := awaitTransition(t, store, transition.ID)
	if settled.Phase != domain.SessionInterfaceTransitionCompleted {
		t.Fatalf("phase = %s, code = %s, error = %s", settled.Phase, settled.ErrorCode, settled.ErrorDetail)
	}
	if got := store.sessions["session-1"].Mode; got != domain.SessionModeChat {
		t.Fatalf("mode = %s, want chat", got)
	}
	if chat.start.ProviderConversationID != "native-1" || chat.start.HistoryMode != ports.ChatHistoryRequired {
		t.Fatalf("chat start = conversation %q, history %v; want native-1 replayed", chat.start.ProviderConversationID, chat.start.HistoryMode)
	}
	if chat.start.Env[sessionenv.EnvBotID] != "bot-1" {
		t.Fatalf("chat env %s = %q, want bot-1", sessionenv.EnvBotID, chat.start.Env[sessionenv.EnvBotID])
	}
}

// terminalHooksAgent is transitionAgent writing, as a real terminal agent
// does, files only its Terminal UI launch needs into the session folder: hooks
// when the workspace is prepared, and a launch file just before the runtime.
type terminalHooksAgent struct{ transitionAgent }

func (terminalHooksAgent) GetAgentHooks(_ context.Context, cfg ports.WorkspaceHookConfig) error {
	return writeAgentFile(cfg.WorkspacePath, ".agent/terminal-hooks.json")
}

func (terminalHooksAgent) PrepareRuntimeLaunch(_ context.Context, cfg ports.WorkspaceHookConfig) error {
	return writeAgentFile(cfg.WorkspacePath, ".agent/launch.json")
}

func writeAgentFile(folder, name string) error {
	path := filepath.Join(folder, filepath.FromSlash(name))
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		return err
	}
	return os.WriteFile(path, []byte("{}"), 0o600)
}

// A bot worker switched from Chat to Terminal UI gets the terminal agent's own
// files in its folder. They are Orchestrator's, so the kill still removes the
// folder instead of keeping it as if the agent had left work there.
func TestBotWorkerSwitchedToTerminalIsCleanedUpOnKill(t *testing.T) {
	manager, store, runtime, _ := newBotTransitionManager(t, domain.SessionModeChat)
	manager.agents = singleAgent{agent: terminalHooksAgent{}}
	folder := store.sessions["session-1"].Metadata.WorkspacePath
	if err := os.MkdirAll(folder, 0o750); err != nil {
		t.Fatal(err)
	}

	transition, err := manager.StartInterfaceTransition(context.Background(), "session-1", domain.SessionModeTUI,
		domain.SessionInterfaceTransitionDrain, domain.SessionInterfaceTransitionHistoryStrict)
	if err != nil {
		t.Fatal(err)
	}
	settled := awaitTransition(t, store, transition.ID)
	if settled.Phase != domain.SessionInterfaceTransitionCompleted {
		t.Fatalf("phase = %s, code = %s, error = %s", settled.Phase, settled.ErrorCode, settled.ErrorDetail)
	}
	rec := store.sessions["session-1"]
	if rec.Mode != domain.SessionModeTUI || runtime.created != 1 || rec.Metadata.RuntimeHandleID == "" {
		t.Fatalf("after the switch: mode %s, terminals created %d, runtime %q", rec.Mode, runtime.created, rec.Metadata.RuntimeHandleID)
	}
	if got := runtime.lastCfg.Env[sessionenv.EnvBotID]; got != "bot-1" {
		t.Fatalf("terminal env %s = %q, want bot-1", sessionenv.EnvBotID, got)
	}
	for _, name := range []string{".agent/terminal-hooks.json", ".agent/launch.json"} {
		if _, err := os.Stat(filepath.Join(folder, filepath.FromSlash(name))); err != nil {
			t.Fatalf("terminal launch did not write %s: %v", name, err)
		}
	}

	if _, err := manager.Kill(context.Background(), "session-1"); err != nil {
		t.Fatalf("kill: %v", err)
	}
	if runtime.destroyed != 1 {
		t.Fatalf("kill destroyed %d terminals, want 1", runtime.destroyed)
	}
	if _, err := os.Stat(folder); !os.IsNotExist(err) {
		entries, _ := os.ReadDir(folder)
		t.Fatalf("worker folder kept after kill (err %v), holding %v", err, entries)
	}
}
