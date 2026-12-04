package sessionmanager

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// A repo that broke after it was added (folder gone, .git removed) refuses
// the worker with one clear error, and leaves no session behind.
func TestBotWorkerOnABrokenRepoGetsAClearError(t *testing.T) {
	f := newBotFixture(t)
	home := f.spawnHome(t)

	cases := []struct {
		name      string
		breakRepo func(t *testing.T)
		want      string
	}{
		{"folder moved", func(t *testing.T) {
			if err := os.Rename(f.web, f.web+"-moved"); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = os.Rename(f.web+"-moved", f.web) })
		}, "is missing"},
		{".git removed", func(t *testing.T) {
			git := filepath.Join(f.web, ".git")
			if err := os.Rename(git, git+"-away"); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = os.Rename(git+"-away", git) })
		}, "no longer a Git repo"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			before := len(f.st.sessions)
			tc.breakRepo(t)
			_, _, _, err := f.m.Spawn(context.Background(), ports.SpawnConfig{Kind: domain.KindWorker, ParentSessionID: home.ID, BotRepoNames: []string{"web"}})
			if !errors.Is(err, ErrBotRepoBroken) || !strings.Contains(err.Error(), tc.want) || !strings.Contains(err.Error(), "side panel") {
				t.Fatalf("err = %v", err)
			}
			if len(f.st.sessions) != before {
				t.Fatal("a refused spawn left a session row")
			}
		})
	}
	// Fixed again: the worker starts.
	f.spawnWorker(t, home, "web")
}
