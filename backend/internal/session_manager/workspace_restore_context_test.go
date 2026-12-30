package sessionmanager

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/kimi"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	browsersvc "github.com/aoagents/agent-orchestrator/backend/internal/service/browser"
)

type restoreContextAgent struct {
	terminalImportAgent
	hooks, runtimeHooks []ports.WorkspaceHookConfig
}

func (a *restoreContextAgent) GetAgentHooks(_ context.Context, cfg ports.WorkspaceHookConfig) error {
	a.hooks = append(a.hooks, cfg)
	return nil
}

func (a *restoreContextAgent) PrepareRuntimeLaunch(_ context.Context, cfg ports.WorkspaceHookConfig) error {
	a.runtimeHooks = append(a.runtimeHooks, cfg)
	return nil
}

func TestWorkspaceBrowserCommandIsScopedBeforeChatCapabilityIssue(t *testing.T) {
	issuer := &recordingBrowserAuthority{authority: browsersvc.NewAuthority()}
	m := New(Deps{DataDir: t.TempDir(), BrowserCapabilities: issuer})
	exe := filepath.Join(t.TempDir(), "ao")
	m.executable = func() (string, error) { return exe, nil }
	m.SetBrowserScripts(func(context.Context) bool { return true }, func() bool { return true })
	for _, tc := range []struct {
		chat                 bool
		id, capability, want string
	}{
		{true, "own", "", exe},
		{true, "different", "", ""},
		{false, "own", "", ""},
		{false, "own", "session-capability", exe},
	} {
		a := &restoreContextAgent{}
		env := map[string]string{EnvSessionID: tc.id, EnvBrowserCapability: tc.capability}
		if err := m.prepareWorkspace(context.Background(), a, "own", t.TempDir(), "", "", ports.AgentConfig{}, env, workspaceRestoreContext{}, tc.chat); err != nil {
			t.Fatal(err)
		}
		if a.hooks[0].BrowserRunCommand != tc.want || env[EnvBrowserCapability] != tc.capability {
			t.Errorf("unexpected command or changed capability for chat=%t, session=%s", tc.chat, tc.id)
		}
	}
}

func TestFreshWorkspaceHooksHaveNoNativeRestoreContext(t *testing.T) {
	a := &restoreContextAgent{}
	m := New(Deps{DataDir: t.TempDir()})
	if err := m.prepareWorkspace(context.Background(), a, "fresh", t.TempDir(), "", "", ports.AgentConfig{}, map[string]string{}, workspaceRestoreContext{}, false); err != nil {
		t.Fatal(err)
	}
	if err := m.prepareRuntimeLaunch(context.Background(), a, "fresh", t.TempDir(), "", "", ports.AgentConfig{}, map[string]string{}, workspaceRestoreContext{}); err != nil {
		t.Fatal(err)
	}
	for _, cfg := range append(a.hooks, a.runtimeHooks...) {
		if cfg.NativeSessionID != "" || cfg.ImportConfigDir != "" {
			t.Fatalf("fresh launch received restore context: %#v", cfg)
		}
	}
}

func TestImportedWorkspaceHooksReceiveSelectedNativeIdentity(t *testing.T) {
	a := &restoreContextAgent{terminalImportAgent: terminalImportAgent{native: true}}
	m, st, _ := newExitedResumeManager(t, &fakeRuntime{}, a)
	rec := st.sessions["mer-1"]
	rec.Mode, rec.Activity.State = domain.SessionModeTUI, domain.ActivityIdle
	rec.Metadata.WorkspacePath = t.TempDir()
	rec.Metadata.RuntimeHandleID, rec.Metadata.RuntimeLaunchID = "", ""
	rec.Metadata.AgentSessionID, rec.Metadata.ProviderConversationID = "selected-native", "selected-native"
	rec.Metadata.ImportSource = &domain.SessionImportSource{NativeID: "selected-native", ConfigDir: t.TempDir(), Transferred: true, Prepared: true}
	st.sessions[rec.ID] = rec
	if _, err := m.ResumeAgentWithMode(context.Background(), rec.ID); err != nil {
		t.Fatal(err)
	}
	if len(a.hooks) != 1 || len(a.runtimeHooks) != 1 {
		t.Fatalf("hooks=%d runtime hooks=%d", len(a.hooks), len(a.runtimeHooks))
	}
	if cfg := a.runtimeHooks[0]; cfg.NativeSessionID != "selected-native" || cfg.ImportConfigDir != rec.Metadata.ImportSource.ConfigDir {
		t.Fatalf("imported restore lost selected identity: %#v", cfg)
	}
	// Workspace hooks apply an import's rules (OpenHands' OPENHANDS_WORK_DIR
	// check, Memcode's sol pin), so they need the same identity.
	if cfg := a.hooks[0]; cfg.NativeSessionID != "selected-native" || cfg.ImportConfigDir != rec.Metadata.ImportSource.ConfigDir {
		t.Fatalf("imported restore hooks lost selected identity: %#v", cfg)
	}
}

func TestWorkspaceRestoreContextUsesPreparedIdentityAndClearsForFresh(t *testing.T) {
	rec := domain.SessionRecord{Metadata: domain.SessionMetadata{AgentSessionID: "copied-id", ImportSource: &domain.SessionImportSource{NativeID: "source-id", ConfigDir: "/source", ResumeNativeID: "copied-id", ResumeConfigDir: "/private"}}}
	for _, adopted := range []bool{false, true} {
		rec.Metadata.ImportSource.Adopted = adopted
		if got := restoredWorkspaceContext(rec, false); got.nativeID != "copied-id" || got.configDir != "/private" {
			t.Fatalf("prepared restore context = %#v", got)
		}
	}
	if got := restoredWorkspaceContext(rec, true); got != (workspaceRestoreContext{}) {
		t.Fatalf("fresh fallback retained native restore fields: %#v", got)
	}
}

type mkdirRestoreWorkspace struct {
	*fakeWorkspace
}

func (w *mkdirRestoreWorkspace) Restore(ctx context.Context, cfg ports.WorkspaceConfig) (ports.WorkspaceInfo, error) {
	if err := os.MkdirAll(cfg.Path, 0o750); err != nil {
		return ports.WorkspaceInfo{}, err
	}
	return w.fakeWorkspace.Restore(ctx, cfg)
}

func TestAdoptedChatRestoresMissingWorkspaceContext(t *testing.T) {
	t.Run("kimi installs hooks without terminal import rejection", func(t *testing.T) {
		launcher := &recordingLauncher{}
		m, st, _ := newChatManager(t, launcher)
		m.agents = testAgentRegistry{domain.HarnessKimi: kimi.New()}
		missingPath := filepath.Join(t.TempDir(), "missing-kimi-ws")
		m.workspace = &mkdirRestoreWorkspace{fakeWorkspace: &fakeWorkspace{path: missingPath}}
		importedHome := filepath.Join(m.dataDir, "native-imports", "kimi", ".native-mer-1")
		st.sessions["mer-1"] = domain.SessionRecord{
			ID: "mer-1", ProjectID: chatTestProject, Kind: domain.KindWorker,
			Harness: domain.HarnessKimi, Mode: domain.SessionModeChat,
			Activity: domain.Activity{State: domain.ActivityExited},
			Metadata: domain.SessionMetadata{
				WorkspacePath:          missingPath,
				Branch:                 "ao/import",
				AgentSessionID:         "kimi-native-1",
				ProviderConversationID: "kimi-native-1",
				ImportSource: &domain.SessionImportSource{
					NativeID:        "kimi-native-1",
					ConfigDir:       t.TempDir(),
					ResumeNativeID:  "kimi-native-1",
					ResumeConfigDir: importedHome,
					Transferred:     true,
					Prepared:        true,
					Adopted:         true,
				},
			},
		}

		if _, err := m.ResumeAgentWithMode(context.Background(), "mer-1"); err != nil {
			t.Fatalf("ResumeAgentWithMode: %v", err)
		}
		if len(launcher.started) != 1 || launcher.started[0].WorkspacePath != missingPath {
			t.Fatalf("chat starts = %+v, want one start in %q", launcher.started, missingPath)
		}
		if _, err := os.Stat(filepath.Join(missingPath, ".kimi", "AGENTS.md")); err != nil {
			t.Fatalf("kimi instructions missing after restore: %v", err)
		}
		if owed, err := m.workspacePrepOwed("mer-1"); err != nil || owed {
			t.Fatalf("workspacePrepOwed = %v, %v; want cleared", owed, err)
		}
	})

	t.Run("other adopted harnesses keep native restore context", func(t *testing.T) {
		launcher := &recordingLauncher{}
		m, st, _ := newChatManager(t, launcher)
		agent := &restoreContextAgent{}
		m.agents = testAgentRegistry{domain.HarnessOpenHands: agent}
		missingPath := filepath.Join(t.TempDir(), "missing-openhands-ws")
		m.workspace = &mkdirRestoreWorkspace{fakeWorkspace: &fakeWorkspace{path: missingPath}}
		configDir := t.TempDir()
		st.sessions["mer-1"] = domain.SessionRecord{
			ID: "mer-1", ProjectID: chatTestProject, Kind: domain.KindWorker,
			Harness: domain.HarnessOpenHands, Mode: domain.SessionModeChat,
			Activity: domain.Activity{State: domain.ActivityExited},
			Metadata: domain.SessionMetadata{
				WorkspacePath:          missingPath,
				Branch:                 "ao/import",
				AgentSessionID:         "selected-native",
				ProviderConversationID: "selected-native",
				ImportSource: &domain.SessionImportSource{
					NativeID:    "selected-native",
					ConfigDir:   configDir,
					Transferred: true,
					Prepared:    true,
					Adopted:     true,
				},
			},
		}

		if _, err := m.ResumeAgentWithMode(context.Background(), "mer-1"); err != nil {
			t.Fatalf("ResumeAgentWithMode: %v", err)
		}
		if len(agent.hooks) != 1 || agent.hooks[0].NativeSessionID != "selected-native" || agent.hooks[0].ImportConfigDir != configDir {
			t.Fatalf("adopted hooks = %#v, want native identity preserved", agent.hooks)
		}
	})
}
