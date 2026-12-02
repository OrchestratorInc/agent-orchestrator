package sessionmanager

import (
	"context"
	"database/sql"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"testing"
	"time"

	_ "modernc.org/sqlite"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/pkg/errid"
)

func requireCauseID(t *testing.T, name string, err error, want errid.ID) {
	t.Helper()
	if err == nil {
		t.Fatalf("%s: no error, want %s", name, want)
	}
	if got, ok := errid.Of(err); !ok || got != want {
		t.Fatalf("%s: error %q has ID %q, want %s", name, err, got, want)
	}
}

// realFullDatabaseError is the error SQLite itself returns for a full database.
func realFullDatabaseError(t *testing.T) error {
	t.Helper()
	db, err := sql.Open("sqlite", filepath.Join(t.TempDir(), "full.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()
	db.SetMaxOpenConns(1)
	for _, q := range []string{"PRAGMA page_size=512", "CREATE TABLE t(x BLOB)", "PRAGMA max_page_count=3"} {
		if _, err := db.Exec(q); err != nil {
			t.Fatal(err)
		}
	}
	_, full := db.Exec("INSERT INTO t VALUES(randomblob(100000))")
	if full == nil {
		t.Fatal("the database did not fill")
	}
	return full
}

// A startup dialog that still owns the terminal at the deadline is named for
// the dialog; a terminal that closed is named for the agent's ending.
func TestAfterStartPromptDeliverNamesWhatHeldThePrompt(t *testing.T) {
	t.Run("dialog", func(t *testing.T) {
		rt := &renderedReadinessRuntime{fakeRuntime: &fakeRuntime{}, screens: []string{testTrustDialog + "\nNo, quit n"}}
		m := newRenderedReadinessManager(rt, &fakeMessenger{}, ports.PromptReadinessHints{
			Patterns: []string{"Grok Build"}, PollInterval: time.Millisecond, Timeout: 20 * time.Millisecond,
			RenderedScreen: true, BlockingPatterns: []string{testTrustDialog},
		})
		_, _, _, err := m.Spawn(ctx, ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindWorker, Prompt: "go"})
		requireCauseID(t, "dialog", err, errid.SessionManagerAfterStartPromptDeliverPromptBlockedByDialog)
	})
	t.Run("terminal closed", func(t *testing.T) {
		// The runtime reports the agent's terminal gone.
		rt := &renderedReadinessRuntime{fakeRuntime: &fakeRuntime{}, screens: []string{"[Process completed]"}}
		m := newRenderedReadinessManager(rt, &fakeMessenger{}, ports.PromptReadinessHints{
			Patterns: []string{"Grok Build"}, PollInterval: time.Millisecond, Timeout: 20 * time.Millisecond,
			RenderedScreen: true, RequireReady: true,
		})
		m.runtime = closedTerminalRuntime{rt}
		_, _, _, err := m.Spawn(ctx, ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindWorker, Prompt: "go"})
		if !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("err = %v, want the deadline kept", err)
		}
		requireCauseID(t, "closed", err, errid.SessionManagerAfterStartPromptDeliverAgentExitedBeforeReady)
	})
}

// Each provisioning step has its own place, raised on a real filesystem and a
// real git.
func TestProvisioningStepsHaveTheirOwnPlaces(t *testing.T) {
	if runtime.GOOS == "windows" || os.Geteuid() == 0 {
		t.Skip("file modes do not stop this user writing")
	}
	t.Run("shared files", func(t *testing.T) {
		m, _, _, _ := newManager()
		projectDir, workspace := t.TempDir(), t.TempDir()
		if err := os.MkdirAll(filepath.Join(projectDir, "cache", "deps"), 0o750); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(workspace, 0o555); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Chmod(workspace, 0o755) })
		project := domain.ProjectRecord{ID: "mer", Path: projectDir, Kind: domain.ProjectKindScratch,
			Config: domain.ProjectConfig{Symlinks: []string{"cache/deps"}}}
		err := m.provisionWorkspaceWith(ctx, project, "mer-1", workspace, attributionDecided, "")
		requireCauseID(t, "read-only workspace", err, errid.SessionManagerSharedFilesLinkPermissionDenied)
	})
	t.Run(".worktreeinclude outside a repository", func(t *testing.T) {
		if _, err := exec.LookPath("git"); err != nil {
			t.Skip("git is not installed")
		}
		m, _, _, _ := newManager()
		projectDir := t.TempDir()
		if err := os.WriteFile(filepath.Join(projectDir, ".worktreeinclude"), []byte(".env\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		project := domain.ProjectRecord{ID: "mer", Path: projectDir}
		err := m.provisionWorkspaceWith(ctx, project, "mer-1", t.TempDir(), attributionDecided, "")
		requireCauseID(t, "not a repository", err, errid.SessionManagerWorktreeIncludeCopyExitedNonZero)
	})
}

// Recording the new session on a full database is named for the disk.
func TestSessionCreateNamesTheStoreFailure(t *testing.T) {
	m, st, _, _ := newManager()
	st.createClientRequestErr = realFullDatabaseError(t)
	_, _, _, err := m.Spawn(ctx, ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindWorker, ClientRequestID: "r1", ClientRequestHash: "h"})
	requireCauseID(t, "full database", err, errid.SessionManagerSessionCreateDiskFull)
}

// A commit that failed because the session is gone names the deletion; one
// that failed for another reason keeps it.
func TestSessionDeletedFactLooksTheSessionUp(t *testing.T) {
	m, st, _, _ := newManager()
	gone := m.sessionDeletedFact(ctx, "mer-gone", errors.New("lifecycle: MarkSpawned for unknown session"))
	requireCauseID(t, "deleted", atPlace(errid.SessionManagerMarkSpawnedCauses, gone), errid.SessionManagerMarkSpawnedSessionDeleted)

	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer"}
	kept := m.sessionDeletedFact(ctx, "mer-1", errors.New("commit refused"))
	requireCauseID(t, "present", atPlace(errid.SessionManagerMarkSpawnedCauses, kept), errid.SessionManagerMarkSpawned)
}

// closedTerminalRuntime is a runtime whose agent terminal has already closed.
type closedTerminalRuntime struct{ *renderedReadinessRuntime }

func (closedTerminalRuntime) IsAlive(context.Context, ports.RuntimeHandle) (bool, error) {
	return false, nil
}

// A workspace step with no place of its own still reaches the client with an
// ID, named by its OS fact.
func TestWorkspaceCreateCatchesUnplacedSteps(t *testing.T) {
	m, _, _, ws := newManager()
	_, statErr := os.Stat(filepath.Join(t.TempDir(), "gone"))
	ws.createErr = statErr
	_, _, _, err := m.Spawn(ctx, ports.SpawnConfig{ProjectID: "mer", Kind: domain.KindWorker})
	if !errors.Is(err, ErrWorkspaceCreate) {
		t.Fatalf("err = %v, want ErrWorkspaceCreate", err)
	}
	requireCauseID(t, "missing folder", err, errid.SessionManagerWorkspaceCreateNotFound)
}
