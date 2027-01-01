package sessionmanager

import (
	"context"
	"errors"
	"slices"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/lifecycle"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
)

// savingLauncher records the conversation settings a Chat restore saves: the
// chat service resumes from those, so they are what moves a chat to the pick.
type savingLauncher struct {
	*recordingLauncher
	saved []RestoreSettings
	err   error
}

func (l *savingLauncher) SaveConversationModel(_ context.Context, _ domain.SessionID, model, effort string) error {
	if l.err != nil {
		return l.err
	}
	l.saved = append(l.saved, RestoreSettings{Model: model, Effort: effort})
	return nil
}

type restoreSettingsFixture struct {
	manager *Manager
	store   interface {
		GetSession(context.Context, domain.SessionID) (domain.SessionRecord, bool, error)
	}
	agent    *recordingAgent
	runtime  *fakeRuntime
	launcher *recordingLauncher
	saver    *savingLauncher
	rec      domain.SessionRecord
}

// newTerminatedSession spawns a Claude Code session on fable at high effort
// and terminates it, keeping its native conversation for the restore.
func newTerminatedSession(t *testing.T, mode domain.SessionMode) restoreSettingsFixture {
	t.Helper()
	return spawnTerminatedWorker(t, ports.SpawnConfig{
		RequestedMode: mode, AgentConfig: ports.AgentConfig{Model: "fable", Effort: "high"},
	}, domain.AgentConfig{Model: "sonnet"})
}

func spawnTerminatedWorker(t *testing.T, cfg ports.SpawnConfig, role domain.AgentConfig) restoreSettingsFixture {
	t.Helper()
	ctx := context.Background()
	dataDir := t.TempDir()
	store, err := sqlitetest.Open(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	project := domain.ProjectRecord{
		ID: "rs", Path: t.TempDir(), RegisteredAt: time.Now().UTC(),
		Config: domain.ProjectConfig{
			AgentConfig: domain.AgentConfig{Model: "sonnet"},
			Worker:      domain.RoleOverride{Harness: domain.HarnessClaudeCode, AgentConfig: role},
		},
	}
	if err := store.UpsertProject(ctx, project); err != nil {
		t.Fatal(err)
	}
	agent, runtime, launcher := &recordingAgent{}, &fakeRuntime{}, &recordingLauncher{}
	saver := &savingLauncher{recordingLauncher: launcher}
	messenger := &fakeMessenger{}
	manager := New(Deps{
		Runtime: runtime, Agents: singleAgent{agent: agent}, Workspace: &fakeWorkspace{path: t.TempDir()},
		Store: store, Messenger: messenger, Lifecycle: lifecycle.New(store, messenger),
		Chat: saver, DataDir: dataDir,
		LookPath: func(string) (string, error) { return "/bin/true", nil },
	})
	manager.SetModelCatalog(tuningCatalog{catalog: ports.AgentModelCatalog{Models: []ports.AgentModelInfo{
		{ID: "fable", Efforts: []string{"low", "high"}},
		{ID: "opus", Efforts: []string{"low", "high"}},
		{ID: "haiku", Efforts: []string{"low"}},
		{ID: "sonnet", IsDefault: true, Efforts: []string{"low", "high"}},
		{ID: "future", RequiresVersion: "99.0.0", UnavailableReason: "needs a newer Claude Code"},
	}}})
	cfg.ProjectID, cfg.Kind, cfg.Prompt = "rs", domain.KindWorker, "continue the task"
	rec, _, _, err := manager.Spawn(ctx, cfg)
	if err != nil {
		t.Fatalf("spawn: %v", err)
	}
	rec.IsTerminated = true
	rec.Activity.State = domain.ActivityExited
	runtime.exitedLaunches = map[string]bool{rec.Metadata.RuntimeLaunchID: true}
	rec.Metadata.AgentSessionID = "native-conversation"
	if err := store.UpdateSession(ctx, rec); err != nil {
		t.Fatal(err)
	}
	*agent = recordingAgent{}
	launcher.started = nil
	runtime.created = 0
	return restoreSettingsFixture{manager: manager, store: store, agent: agent, runtime: runtime, launcher: launcher, saver: saver, rec: rec}
}

func (f restoreSettingsFixture) launched(t *testing.T, mode domain.SessionMode) (model, effort string, ok bool) {
	t.Helper()
	if mode == domain.SessionModeChat {
		if len(f.launcher.started) == 0 {
			return "", "", false
		}
		return f.launcher.started[0].Model, f.launcher.started[0].Effort, true
	}
	if f.runtime.created == 0 {
		return "", "", false
	}
	return f.agent.lastConfig.Model, f.agent.lastConfig.Effort, true
}

func TestRestoreMovedEffortOnDefaultModel(t *testing.T) {
	for _, mode := range []domain.SessionMode{domain.SessionModeChat, domain.SessionModeTUI} {
		for inherited, want := range map[string]string{"max": "", "high": "high"} {
			t.Run(string(mode)+"/"+inherited, func(t *testing.T) {
				f := spawnTerminatedWorker(t, ports.SpawnConfig{
					RequestedMode: mode, Harness: domain.HarnessClaudeCode, MovedHere: true,
				}, domain.AgentConfig{Model: "opus", Effort: inherited})
				if f.rec.Metadata.Model != "" || f.rec.Metadata.Effort != want || f.rec.MoveEffortOverride == nil || *f.rec.MoveEffortOverride {
					t.Fatalf("import model=%q effort=%q want %q override=%v", f.rec.Metadata.Model, f.rec.Metadata.Effort, want, f.rec.MoveEffortOverride)
				}
				if _, err := f.manager.RestoreWithMode(t.Context(), f.rec.ID); err != nil {
					t.Fatal(err)
				}
				if model, effort, ok := f.launched(t, mode); !ok || model != "" || effort != want {
					t.Fatalf("restore launched=%t model=%q effort=%q want %q", ok, model, effort, want)
				}
			})
		}
	}
}

func TestRestoreMovedEffort(t *testing.T) {
	for _, mode := range []domain.SessionMode{domain.SessionModeChat, domain.SessionModeTUI} {
		for _, tc := range []struct {
			name         string
			override     bool
			effort, want string
			picks        RestoreSettings
		}{
			{"inherit", false, "", "high", RestoreSettings{}},
			{"model_only", false, "", "high", RestoreSettings{Model: "sonnet"}},
			{"same_level", false, "", "high", RestoreSettings{Model: "opus", Effort: "high"}},
			{"reset", true, "", "", RestoreSettings{}},
			{"level", true, "low", "low", RestoreSettings{}},
		} {
			t.Run(string(mode)+"/"+tc.name, func(t *testing.T) {
				f := spawnTerminatedWorker(t, ports.SpawnConfig{
					RequestedMode: mode, Harness: domain.HarnessClaudeCode, MovedHere: true,
					AgentConfig: ports.AgentConfig{Model: "opus", Effort: tc.effort}, EffortOverride: tc.override,
				}, domain.AgentConfig{Model: "opus", Effort: "high"})
				if _, err := f.manager.RestoreWithSettings(t.Context(), f.rec.ID, tc.picks); err != nil {
					t.Fatal(err)
				}
				wantModel := "opus"
				if tc.picks.Model != "" {
					wantModel = tc.picks.Model
				}
				if model, effort, ok := f.launched(t, mode); !ok || model != wantModel || effort != tc.want {
					t.Fatalf("restore launched=%t model=%q effort=%q, want %q and %q", ok, model, effort, wantModel, tc.want)
				}
				stored, found, err := f.store.GetSession(t.Context(), f.rec.ID)
				wantOverride := tc.override || tc.picks.Effort != ""
				if err != nil || !found || stored.MoveEffortOverride == nil || *stored.MoveEffortOverride != wantOverride || stored.Metadata.Effort != tc.want {
					t.Fatalf("expected effort %q with override %t after restore, found=%v err=%v", tc.want, wantOverride, found, err)
				}
			})
		}
	}
}

func TestRestoreWithSettingsRelaunchesOnNewModel(t *testing.T) {
	for _, mode := range []domain.SessionMode{domain.SessionModeChat, domain.SessionModeTUI} {
		for _, tc := range []struct {
			name                string
			picks               RestoreSettings
			wantModel, wantEffr string
		}{
			{name: "keeps_saved_effort", picks: RestoreSettings{Model: "opus"}, wantModel: "opus", wantEffr: "high"},
			{name: "explicit_effort", picks: RestoreSettings{Model: "opus", Effort: "low"}, wantModel: "opus", wantEffr: "low"},
			{name: "saved_effort_unsupported", picks: RestoreSettings{Model: "haiku"}, wantModel: "haiku", wantEffr: ""},
		} {
			t.Run(string(mode)+"/"+tc.name, func(t *testing.T) {
				f := newTerminatedSession(t, mode)
				ctx := context.Background()
				if _, err := f.manager.RestoreWithSettings(ctx, f.rec.ID, tc.picks); err != nil {
					t.Fatalf("restore: %v", err)
				}
				model, effort, ok := f.launched(t, mode)
				if !ok || model != tc.wantModel || effort != tc.wantEffr {
					t.Fatalf("launched=%t model=%q effort=%q, want %q %q", ok, model, effort, tc.wantModel, tc.wantEffr)
				}
				if mode == domain.SessionModeChat {
					if got := f.launcher.started[0].ProviderConversationID; got != f.rec.Metadata.ProviderConversationID {
						t.Fatalf("Chat conversation = %q, want %q", got, f.rec.Metadata.ProviderConversationID)
					}
				} else if f.agent.restoreCalls != 1 || f.agent.lastRestore.Session.Metadata[ports.MetadataKeyAgentSessionID] != "native-conversation" {
					t.Fatalf("native restore lost the conversation: %+v", f.agent.lastRestore)
				}
				wantSaved := []RestoreSettings{{Model: tc.wantModel, Effort: tc.wantEffr}}
				if mode == domain.SessionModeTUI {
					wantSaved = nil
				}
				if !slices.Equal(f.saver.saved, wantSaved) {
					t.Fatalf("conversation settings saved = %+v, want %+v", f.saver.saved, wantSaved)
				}
				stored, _, err := f.store.GetSession(ctx, f.rec.ID)
				if err != nil || stored.IsTerminated || stored.Metadata.Model != tc.wantModel || stored.Metadata.Effort != tc.wantEffr {
					t.Fatalf("stored: err=%v terminated=%t model=%q effort=%q", err, stored.IsTerminated, stored.Metadata.Model, stored.Metadata.Effort)
				}
			})
		}
	}
}

func TestRestoreWithSettingsRefusesBeforeAnyChange(t *testing.T) {
	for _, tc := range []struct {
		name  string
		picks RestoreSettings
		want  error
	}{
		{name: "unavailable_model", picks: RestoreSettings{Model: "future"}, want: ErrUnsupportedModel},
		{name: "unsupported_effort", picks: RestoreSettings{Model: "opus", Effort: "max"}, want: ports.ErrUnsupportedEffort},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newTerminatedSession(t, domain.SessionModeChat)
			ctx := context.Background()
			_, err := f.manager.RestoreWithSettings(ctx, f.rec.ID, tc.picks)
			if !errors.Is(err, tc.want) {
				t.Fatalf("restore err = %v, want %v", err, tc.want)
			}
			if _, _, ok := f.launched(t, domain.SessionModeChat); ok {
				t.Fatal("a refused pick launched the agent")
			}
			if len(f.saver.saved) != 0 {
				t.Fatalf("a refused pick saved conversation settings %+v", f.saver.saved)
			}
			stored, _, _ := f.store.GetSession(ctx, f.rec.ID)
			if !stored.IsTerminated || stored.Metadata.Model != "fable" || stored.Metadata.Effort != "high" {
				t.Fatalf("refused pick changed the session: terminated=%t model=%q effort=%q", stored.IsTerminated, stored.Metadata.Model, stored.Metadata.Effort)
			}
		})
	}
}

func TestResolveRestoreSettingsRefusesModelOutsideStaticCatalog(t *testing.T) {
	f := newTerminatedSession(t, domain.SessionModeTUI)
	rec := f.rec
	rec.Harness = domain.HarnessAmp
	if _, _, err := f.manager.resolveRestoreSettings(context.Background(), rec, RestoreSettings{Model: "no-such-mode"}); !errors.Is(err, ErrUnsupportedModel) {
		t.Fatalf("err = %v, want ErrUnsupportedModel", err)
	}
}

func TestRestoreWithSettingsRefusesLiveSession(t *testing.T) {
	f := newTerminatedSession(t, domain.SessionModeChat)
	ctx := context.Background()
	live := f.rec
	live.IsTerminated = false
	store := f.manager.store
	if err := store.UpdateSession(ctx, live); err != nil {
		t.Fatal(err)
	}
	if _, err := f.manager.RestoreWithSettings(ctx, live.ID, RestoreSettings{Model: "opus"}); !errors.Is(err, ErrNotRestorable) {
		t.Fatalf("err = %v, want ErrNotRestorable", err)
	}
}

// A session on the agent's default model keeps it when a restore picks only an
// effort, even though the project and role now name a model.
func TestRestoreWithSettingsEffortOnlyKeepsDefaultModel(t *testing.T) {
	for _, mode := range []domain.SessionMode{domain.SessionModeChat, domain.SessionModeTUI} {
		t.Run(string(mode), func(t *testing.T) {
			f := newTerminatedSession(t, mode)
			ctx := context.Background()
			rec, _, _ := f.store.GetSession(ctx, f.rec.ID)
			rec.Metadata.Model, rec.Metadata.Effort = "", ""
			if err := f.manager.store.UpdateSession(ctx, rec); err != nil {
				t.Fatal(err)
			}
			if _, err := f.manager.RestoreWithSettings(ctx, rec.ID, RestoreSettings{Effort: "low"}); err != nil {
				t.Fatalf("restore: %v", err)
			}
			model, effort, ok := f.launched(t, mode)
			if !ok || model != "" || effort != "low" {
				t.Fatalf("launched=%t model=%q effort=%q, want the default model at low", ok, model, effort)
			}
			stored, _, _ := f.store.GetSession(ctx, rec.ID)
			if stored.Metadata.Model != "" || stored.Metadata.Effort != "low" {
				t.Fatalf("stored model=%q effort=%q", stored.Metadata.Model, stored.Metadata.Effort)
			}
		})
	}
}

// A valid pick is saved only once the restore's own guards pass.
func TestRestoreWithSettingsRefusedByLaterGuardKeepsSavedModel(t *testing.T) {
	f := newTerminatedSession(t, domain.SessionModeTUI)
	ctx := context.Background()
	rec, _, _ := f.store.GetSession(ctx, f.rec.ID)
	rec.Metadata.WorkspacePath = ""
	if err := f.manager.store.UpdateSession(ctx, rec); err != nil {
		t.Fatal(err)
	}
	if _, err := f.manager.RestoreWithSettings(ctx, rec.ID, RestoreSettings{Model: "opus"}); !errors.Is(err, ErrIncompleteHandle) {
		t.Fatalf("err = %v, want ErrIncompleteHandle", err)
	}
	stored, _, _ := f.store.GetSession(ctx, rec.ID)
	if stored.Metadata.Model != "fable" || stored.Metadata.Effort != "high" {
		t.Fatalf("a refused restore saved model=%q effort=%q", stored.Metadata.Model, stored.Metadata.Effort)
	}
}

// A saved model that has left the catalog does not block an effort-only pick:
// a plain restore would still launch it, so this one does too.
func TestRestoreWithSettingsEffortOnlyKeepsARetiredSavedModel(t *testing.T) {
	f := newTerminatedSession(t, domain.SessionModeChat)
	ctx := context.Background()
	rec, _, _ := f.store.GetSession(ctx, f.rec.ID)
	rec.Metadata.Model = "future"
	if err := f.manager.store.UpdateSession(ctx, rec); err != nil {
		t.Fatal(err)
	}
	if _, err := f.manager.RestoreWithSettings(ctx, rec.ID, RestoreSettings{Effort: "low"}); err != nil {
		t.Fatalf("restore: %v", err)
	}
	if model, effort, ok := f.launched(t, domain.SessionModeChat); !ok || model != "future" || effort != "low" {
		t.Fatalf("launched=%t model=%q effort=%q, want future at low", ok, model, effort)
	}
}

// A failed conversation save leaves the session as it was, and a retry of a
// pick the session already holds still saves it where a resumed chat reads it.
func TestRestoreWithSettingsRetryRepairsTheConversationSettings(t *testing.T) {
	f := newTerminatedSession(t, domain.SessionModeChat)
	ctx := context.Background()
	f.saver.err = errors.New("database is locked")
	if _, err := f.manager.RestoreWithSettings(ctx, f.rec.ID, RestoreSettings{Model: "opus"}); err == nil {
		t.Fatal("restore succeeded although the conversation settings were not saved")
	}
	stored, _, _ := f.store.GetSession(ctx, f.rec.ID)
	if stored.Metadata.Model != "fable" || !stored.IsTerminated {
		t.Fatalf("a failed save changed the session: model=%q terminated=%t", stored.Metadata.Model, stored.IsTerminated)
	}
	if _, _, ok := f.launched(t, domain.SessionModeChat); ok {
		t.Fatal("a failed save launched the agent")
	}

	// The session and the conversation drifted apart: the session already says opus.
	f.saver.err = nil
	stored.Metadata.Model = "opus"
	if err := f.manager.store.UpdateSession(ctx, stored); err != nil {
		t.Fatal(err)
	}
	if _, err := f.manager.RestoreWithSettings(ctx, f.rec.ID, RestoreSettings{Model: "opus"}); err != nil {
		t.Fatalf("retry: %v", err)
	}
	if len(f.saver.saved) != 1 || f.saver.saved[0].Model != "opus" {
		t.Fatalf("conversation settings saved = %+v, want opus", f.saver.saved)
	}
}
