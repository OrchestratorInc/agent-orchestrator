package sessionmanager

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/agentlaunch"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	browsersvc "github.com/aoagents/agent-orchestrator/backend/internal/service/browser"
	"github.com/aoagents/agent-orchestrator/backend/pkg/errid"
)

// A start that fails after the API answered has no error body to carry the ID,
// so it is stored on the session next to the reason. The second case redacts
// the error first; the third has no ID and stores none.
func TestSpawnAsyncChat_FailedStartStoresTheErrorID(t *testing.T) {
	id, ok := errid.Parse("1418000121") // made up: no real ID exists yet
	if !ok {
		t.Fatal("made-up test ID did not parse")
	}
	const secret = "sk-very-secret"
	place := errid.New(id, "branch already checked out by "+secret)
	for name, tc := range map[string]struct {
		createErr error
		wantID    string
	}{
		"plain":    {place, "1418000121"},
		"redacted": {agentlaunch.RedactError(place, map[string]string{"API_KEY": secret}), "1418000121"},
		"no id":    {errors.New("branch already checked out"), ""},
	} {
		launcher := &recordingLauncher{}
		m, st, _ := newChatManager(t, launcher)
		m.browserCapabilities = browsersvc.NewAuthority()
		deferred := deferredBackground(m)
		m.workspace.(*fakeWorkspace).createErr = tc.createErr

		rec, _, _, err := m.Spawn(context.Background(), asyncChatSpawnConfig("do the thing"))
		if err != nil {
			t.Fatalf("%s: spawn: %v", name, err)
		}
		(*deferred)[0]()

		stored := st.sessions[rec.ID]
		if stored.ProvisionState != domain.SessionProvisionFailed || stored.ProvisionError == "" {
			t.Fatalf("%s: stored = state %q, error %q; want a failed start with a reason", name, stored.ProvisionState, stored.ProvisionError)
		}
		if stored.ProvisionErrorID != tc.wantID {
			t.Errorf("%s: stored error ID = %q, want %q", name, stored.ProvisionErrorID, tc.wantID)
		}

		// A retry that gets as far as provisioning clears the ID with the reason.
		if _, err := m.setProvisionState(context.Background(), rec.ID, domain.SessionProvisionProvisioning, ""); err != nil {
			t.Fatal(err)
		}
		if cleared := st.sessions[rec.ID]; cleared.ProvisionError != "" || cleared.ProvisionErrorID != "" {
			t.Errorf("%s: after a retry: error %q, id %q; want both empty", name, cleared.ProvisionError, cleared.ProvisionErrorID)
		}
	}
}

// A retry of a failed start that fails again stores the new failure's ID, on
// both paths: a live controller that only drains, and a provider conversation
// that is resumed first. The observer gets the failure itself, not a stand-in.
func TestRetryFailedChatSpawn_FailedRetryStoresTheErrorID(t *testing.T) {
	id, ok := errid.Parse("1418000121") // made up: no real ID exists yet
	if !ok {
		t.Fatal("made-up test ID did not parse")
	}
	for _, live := range []bool{true, false} {
		launcher := &recordingLauncher{live: live, drainErr: errid.New(id, "controller stopped before dispatch")}
		m, st, _ := newChatManager(t, launcher)
		var observed error
		m.SetProvisionObserver(func(_ context.Context, _ domain.SessionRecord, state domain.SessionProvisionState, cause error) {
			if state == domain.SessionProvisionFailed {
				observed = cause
			}
		})
		st.sessions["mer-1"] = domain.SessionRecord{
			ID: "mer-1", ProjectID: chatTestProject, Kind: domain.KindWorker,
			Harness: domain.HarnessCodex, Mode: domain.SessionModeChat,
			ProvisionState: domain.SessionProvisionFailed, ProvisionError: "first failure",
			Metadata: domain.SessionMetadata{WorkspacePath: t.TempDir(), Branch: "ao/mer-1", ProviderConversationID: "thread-existing"},
		}
		if _, err := m.ResumeAgentWithMode(context.Background(), "mer-1"); err == nil {
			t.Fatalf("live=%v: retry succeeded, want the drain failure", live)
		}
		stored := st.sessions["mer-1"]
		if stored.ProvisionState != domain.SessionProvisionFailed || stored.ProvisionErrorID != "1418000121" {
			t.Errorf("live=%v: stored = state %q, id %q; want failed with 1418000121", live, stored.ProvisionState, stored.ProvisionErrorID)
		}
		if got, found := errid.Of(observed); !found || got != id {
			t.Errorf("live=%v: observer cause %v has ID %q, %v; want %q", live, observed, got, found, id)
		}
	}
}

// The synchronous spawn path, through the manager's own wrapping: the stage
// wrap ("spawn %s: %w: %w"), the step-and-cause classification, and for a
// runtime create the manager's own RedactError over the project's env values.
func TestSpawn_SyncFailureKeepsTheErrorID(t *testing.T) {
	id, ok := errid.Parse("1418000121") // made up: no real ID exists yet
	if !ok {
		t.Fatal("made-up test ID did not parse")
	}

	t.Run("workspace create", func(t *testing.T) {
		m, _, _, ws := newManager()
		ws.createErr = errid.New(id, "create worktree failed")
		_, _, _, err := m.Spawn(ctx, ports.SpawnConfig{ProjectID: "mer"})
		if !errors.Is(err, ErrWorkspaceCreate) {
			t.Fatalf("Spawn err = %v, want ErrWorkspaceCreate", err)
		}
		if got, found := errid.Of(err); !found || got != id {
			t.Fatalf("Of(spawn error) = %q, %v; want %q", got, found, id)
		}
	})

	t.Run("runtime create, redacted by the manager", func(t *testing.T) {
		m, st, _, _ := newManager()
		project := st.projects["mer"]
		project.Config.Env = map[string]string{"PROJECT_TOKEN": "runtime-secret"}
		st.projects["mer"] = project
		m.runtime = &fakeRuntime{createErr: errid.New(id, "boom with runtime-secret")}
		_, _, _, err := m.Spawn(ctx, ports.SpawnConfig{ProjectID: "mer"})
		if !errors.Is(err, ErrRuntimeCreate) {
			t.Fatalf("Spawn err = %v, want ErrRuntimeCreate", err)
		}
		if strings.Contains(err.Error(), "runtime-secret") || !strings.Contains(err.Error(), "[REDACTED]") {
			t.Fatalf("Spawn err = %v, want the secret redacted", err)
		}
		if got, found := errid.Of(err); !found || got != id {
			t.Fatalf("Of(redacted spawn error) = %q, %v; want %q", got, found, id)
		}
	})
}

// The manager's own start places attach their IDs inside the stage wrap, so
// the stage, the step and the old code are unchanged.
func TestSpawnPlacesAttachTheirErrorID(t *testing.T) {
	requireID := func(t *testing.T, name string, err error, want errid.ID) {
		t.Helper()
		if got, ok := errid.Of(err); !ok || got != want {
			t.Fatalf("%s: error %v has ID %q, want %s", name, err, got, want)
		}
	}

	t.Run("HarnessKnownCheck", func(t *testing.T) {
		m, _, _, _ := newManager()
		m.agents = missingAgents{}
		_, _, _, err := m.Spawn(ctx, ports.SpawnConfig{ProjectID: "mer", Harness: domain.HarnessCodex})
		if !errors.Is(err, ErrUnknownHarness) {
			t.Fatalf("err = %v, want ErrUnknownHarness", err)
		}
		requireID(t, "unknown agent", err, errid.SessionManagerHarnessKnownCheckUnknownHarness)
	})

	t.Run("HarnessRequiredCheck", func(t *testing.T) {
		st := newFakeStore()
		st.projects["mer"] = domain.ProjectRecord{ID: "mer"}
		m := New(Deps{
			Runtime: &fakeRuntime{}, Agents: fakeAgents{}, Workspace: &fakeWorkspace{}, Store: st,
			Messenger: &fakeMessenger{}, Lifecycle: &fakeLCM{store: st},
			LookPath: func(string) (string, error) { return "/bin/true", nil },
		})
		_, _, _, err := m.Spawn(ctx, ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindWorker})
		if !errors.Is(err, ErrMissingHarness) {
			t.Fatalf("err = %v, want ErrMissingHarness", err)
		}
		requireID(t, "no agent", err, errid.SessionManagerHarnessRequiredCheckHarnessRequired)
	})

	t.Run("HarnessUseBegin", func(t *testing.T) {
		m, _, _, _ := newManager()
		m.SetHarnessUseGate(&rejectingHarnessUseGate{})
		_, _, _, err := m.Spawn(ctx, ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindWorker, Harness: domain.HarnessCodex})
		requireID(t, "install active", err, errid.SessionManagerHarnessUseBeginInstallActive)
	})

	t.Run("TerminalModeCheck", func(t *testing.T) {
		m, _, _, _ := newManager()
		_, _, _, err := m.Spawn(ctx, ports.SpawnConfig{ProjectID: "mer", Harness: domain.HarnessUnreal, RequestedMode: domain.SessionModeTUI})
		requireID(t, "chat-only agent", err, errid.SessionManagerTerminalModeCheckTerminalUnsupported)
	})

	t.Run("SetupScriptRun", func(t *testing.T) {
		for name, tc := range map[string]struct {
			command string
			want    errid.ID
		}{
			"failure status": {"exit 3", errid.SessionManagerSetupScriptRunExitedNonZero},
			"not found":      {"ao-no-such-setup-command-513", errid.SessionManagerSetupScriptRunSetupCommandNotFound},
			"not runnable":   {"/dev/null", errid.SessionManagerSetupScriptRunSetupCommandNotExecutable},
		} {
			m, st, _, ws := newManager()
			ws.path = t.TempDir() // the shell starts in the workspace
			project := st.projects["mer"]
			project.Config.PostCreate = []string{tc.command}
			st.projects["mer"] = project
			_, _, _, err := m.Spawn(ctx, ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindWorker})
			if !errors.Is(err, ErrWorkspaceProvision) {
				t.Fatalf("%s: err = %v, want ErrWorkspaceProvision", name, err)
			}
			requireID(t, name, err, tc.want)
		}
	})

	t.Run("AgentAccountResolve", func(t *testing.T) {
		m, _, _, _ := newManager()
		_, _, _, err := m.Spawn(ctx, ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindWorker, AgentAccountID: "acct-gone"})
		requireID(t, "unknown account", err, errid.SessionManagerAgentAccountResolveAccountUnknown)
	})
}

// A setup step stopped at its time limit is a timeout, as its message says.
func TestTimedOutSetupStepIsATimeout(t *testing.T) {
	err := &SetupStepError{Step: 1, TimedOut: true, Err: errors.New("signal: killed")}
	if got := spawnCause(err); got != errid.CauseTimeout {
		t.Fatalf("spawnCause = %d, want timeout", got)
	}
}
