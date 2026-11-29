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
