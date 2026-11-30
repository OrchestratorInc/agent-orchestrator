package sessionmanager

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/agentlaunch"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	browsersvc "github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/browser"
	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/errid"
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
		m, st, _ := newChatManager(launcher)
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
		m, st, _ := newChatManager(launcher)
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
